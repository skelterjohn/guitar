import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link } from 'react-router-dom';
import { pdfUrl } from '../config.js';
import { acquirePdfDocument, probeWorkerHealth, releasePdfDocument } from '../pdfDocumentCache.js';
import { getCachedRender, setCachedRender, clearRenderCacheForUrl } from '../pdfRenderCache.js';
import {
  findPdfByFile,
  getPieceLabelPreference,
  pdfFileForPiece,
  pdfFilesMatch,
  setPieceLabelPreference,
} from '../utils/pieceLabelPreference.js';
import AnnotationDownloadModal from './AnnotationDownloadModal.jsx';
import AnnotationSaveConflictModal from './AnnotationSaveConflictModal.jsx';
import AnnotationHelpModal from './AnnotationHelpModal.jsx';
import AnnotationOverlay from './AnnotationOverlay.jsx';
import AnnotationMenu from './AnnotationMenu.jsx';
import BookNewSubpartModal from './BookNewSubpartModal.jsx';
import ChevronIcon from './ChevronIcon.jsx';
import DownloadIcon from './DownloadIcon.jsx';
import PdfLinkList from './PdfLinkList.jsx';
import PrintIcon from './PrintIcon.jsx';
import SyncIcon from './SyncIcon.jsx';
import Toast from './Toast.jsx';
import {
  getAnnotationColorPreference,
  resolveAnnotationColor,
  setAnnotationColorPreference,
} from '../utils/annotationColorPreference.js';
import { createDebouncedSave, createStrokeId, loadAnnotations, requestPersistentStorage, saveAnnotations, setAnnotationSyncHash as persistAnnotationSyncHash, clearAnnotationSyncHash, getPromptedRemoteHash, setPromptedRemoteHash } from '../utils/pdfAnnotations.js';
import {
  buildAnnotationSyncPayload,
  EMPTY_ANNOTATION_RASTERS_HASH,
  isEmptyAnnotationRastersHash,
} from '../utils/annotationSync.js';
import {
  downloadRemoteAnnotations,
  getAnnotationRasters,
  storeAnnotationRasters,
} from '../bookendClient.js';
import { createPenScrollLock } from '../utils/penScrollLock.js';
import { glyphDrawSpecFromDrop } from '../utils/annotationRaster.js';
import { mergeAnnotationPages } from '../utils/annotationMerge.js';
import {
  createLayerRasterRecord,
  createPageLayersRecord,
  normalizePageEntry,
  normalizePages,
  pageHasLayers,
} from '../utils/annotationPages.js';
import { PEN_COLOR } from '../utils/stylusInput.js';
import { viewRouteFilename } from '../utils/pdfPaths.js';
import { buildPrintSheets } from '../utils/printPdf.js';
import { getLastPage, setLastPage } from '../utils/pdfLastPagePreference.js';
import { bookViewNavBounds, catalogPath, isBookPath, repPath, viewPath } from '../seo.js';

// How long a full render pass gets before it's treated as stuck. Generous
// relative to how long these PDFs actually take to render (seconds, not
// this), so it only fires on a genuine stall — e.g. a canvas whose backing
// store got silently corrupted or evicted by the browser under GPU memory
// pressure, which never throws a JS error and never completes on its own.
const RENDER_WATCHDOG_MS = 10000;

function loadStatusMessage(phase) {
  switch (phase) {
    case 'downloading':
      return 'Downloading…';
    case 'rendering':
      return 'Rendering…';
    default:
      return 'Loading…';
  }
}

export default function PdfViewer({
  filename,
  currentFile: currentFileOverride,
  pdfHash,
  pdfUrl: pdfUrlOverride,
  loadPdfBytes,
  downloadHref,
  downloadName: downloadNameOverride,
  onDownload,
  pdfs = [],
  pieceKey = null,
  sectionPieces = [],
  sectionTitle = null,
  sectionId = null,
  backTo = catalogPath,
  backLabel = 'Catalog',
  viewState,
  pageStart = null,
  pageEnd = null,
  bookPieceName = null,
  onCreateSubpart = null,
  syncUser = null,
}) {
  const currentFile = currentFileOverride ?? filename;
  const url = pdfUrlOverride ?? pdfUrl(filename, pdfHash);
  const downloadLink = downloadHref === undefined ? url : downloadHref;
  const downloadName = downloadNameOverride ?? viewRouteFilename(filename);
  const viewContext = backTo === repPath ? 'rep' : isBookPath(backTo) ? 'book' : 'catalog';
  // Bookend annotation APIs use the plain PDF basename; rep syncs pass site=rep.
  const syncFile = viewContext === 'rep' ? viewRouteFilename(currentFile) : currentFile;
  const syncSite = viewContext === 'rep' ? 'rep' : undefined;
  const currentLabel = findPdfByFile(pdfs, currentFile)?.label;

  useEffect(() => {
    if (pieceKey && currentLabel) {
      setPieceLabelPreference(pieceKey, currentLabel);
    }
  }, [pieceKey, currentLabel]);
  const containerRef = useRef(null);
  const canvasRefs = useRef([]);
  const slotRefs = useRef([]);
  const renderIdRef = useRef(0);
  const renderTasksRef = useRef([]);
  const pdfDocRef = useRef(null);
  const navigationRef = useRef({
    goToPrev: () => {},
    goToNext: () => {},
  });
  const toolbarRef = useRef(null);
  const toolbarStartRef = useRef(null);
  const toolbarEndRef = useRef(null);
  const pageNavRef = useRef(null);
  const resetPageScrollRef = useRef(() => {});
  const scrollToTopPendingRef = useRef(true);
  const loadedUrlRef = useRef(null);
  const headerHiddenRef = useRef(false);
  const currentPageRef = useRef(1);
  const [pageNavLeft, setPageNavLeft] = useState(null);
  const [pageCount, setPageCount] = useState(0);
  const [pageMediaSizes, setPageMediaSizes] = useState([]);
  const [pageBaseDisplaySizes, setPageBaseDisplaySizes] = useState([]);
  const [currentPage, setCurrentPage] = useState(1);
  const pageRange = useMemo(() => {
    if (pageStart == null && pageEnd == null) return null;
    return {
      pageStart: pageStart ?? 1,
      pageEnd: pageEnd ?? pageStart ?? 1,
    };
  }, [pageStart, pageEnd]);
  const navBounds = useMemo(
    () => bookViewNavBounds(pageCount, pageRange),
    [pageCount, pageRange],
  );
  const navBoundsRef = useRef(navBounds);
  navBoundsRef.current = navBounds;
  const [status, setStatus] = useState('loading');
  const [loadPhase, setLoadPhase] = useState('loading');
  const [displayReady, setDisplayReady] = useState(false);
  // Bumped to force fresh <canvas> DOM nodes (via the page slot `key`) when
  // a render pass is stuck — a corrupted or GPU-evicted canvas can't be
  // recovered by rendering into it again, it needs to be replaced.
  const [canvasEpoch, setCanvasEpoch] = useState(0);
  // Set only after an auto-remediation attempt also fails to produce a
  // frame, so the viewer can offer the same reload a user would otherwise
  // have to discover on their own.
  const [renderStuck, setRenderStuck] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [headerHidden, setHeaderHidden] = useState(false);
  const [footerHidden, setFooterHidden] = useState(true);
  const [pdfZoom, setPdfZoom] = useState(1);
  const [pageAnnotations, setPageAnnotations] = useState({});
  const [annotationMenu, setAnnotationMenu] = useState(null);
  const [glyphDragActive, setGlyphDragActive] = useState(false);
  const [glyphDragPreview, setGlyphDragPreview] = useState(null);
  const [glyphDropRequest, setGlyphDropRequest] = useState(null);
  const [layerClearRequest, setLayerClearRequest] = useState(null);
  const [annotationTool, setAnnotationTool] = useState(null);
  const [annotationColor, setAnnotationColor] = useState(
    () => getAnnotationColorPreference() ?? PEN_COLOR,
  );
  const [storageWarning, setStorageWarning] = useState('');
  const [annotationHelpOpen, setAnnotationHelpOpen] = useState(false);
  const [printSheets, setPrintSheets] = useState(null);
  const [printBusy, setPrintBusy] = useState(false);
  const printPageStyle = useMemo(() => {
    if (!printSheets?.length) return '';
    const [first] = printSheets;
    // Sized in px (matching the sheet images' own pixel dimensions) rather than
    // physical units, so the page box and the image box resolve from the same
    // numbers instead of two independently-rounded unit conversions — a mismatch
    // there is what was producing a blank page after every real one.
    return `@page { size: ${first.width}px ${first.height}px; margin: 0; }`;
  }, [printSheets]);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [newPartStart, setNewPartStart] = useState(null);
  const [newPartLabel, setNewPartLabel] = useState('');
  const [subpartModalOpen, setSubpartModalOpen] = useState(false);
  const [subpartBusy, setSubpartBusy] = useState(false);
  const [subpartError, setSubpartError] = useState('');
  const [annotationSyncHash, setAnnotationSyncHash] = useState(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [annotationDownloadOffer, setAnnotationDownloadOffer] = useState(null);
  const [annotationDownloadBusy, setAnnotationDownloadBusy] = useState(false);
  const [annotationDownloadBusyAction, setAnnotationDownloadBusyAction] = useState(null);
  const [annotationDownloadError, setAnnotationDownloadError] = useState('');
  const [annotationSyncPending, setAnnotationSyncPending] = useState(false);
  // Remote annotations that are known to differ from what's on this device —
  // set as soon as a diff is detected, and kept around (even after "Keep
  // current" dismisses the initial modal) so Save can offer merge/overwrite
  // instead of silently clobbering them.
  const [annotationRemoteConflict, setAnnotationRemoteConflict] = useState(null);
  const [saveConflictPrompt, setSaveConflictPrompt] = useState(null);
  const [saveConflictBusy, setSaveConflictBusy] = useState(false);
  const [saveConflictBusyAction, setSaveConflictBusyAction] = useState(null);
  const [saveConflictError, setSaveConflictError] = useState('');

  const canCreateSubpart = viewContext === 'book' && bookPieceName && onCreateSubpart;
  const showNewPartButton = canCreateSubpart && pageStart == null;

  const hasAnnotations = useMemo(
    () => Object.values(pageAnnotations).some((entry) => pageHasLayers(entry)),
    [pageAnnotations],
  );
  const showSyncButton =
    Boolean(syncUser) &&
    !annotationSyncHash &&
    !saveConflictPrompt &&
    (hasAnnotations || annotationSyncPending);

  const pdfZoomRef = useRef(1);
  const pendingZoomScrollRef = useRef(null);
  const pageBaseDisplaySizesRef = useRef([]);
  const isPinchingRef = useRef(false);
  const penScrollLockRef = useRef(null);
  const lastPenTapRef = useRef(null);
  const saveAnnotationsRef = useRef(null);
  const pageRastersRef = useRef({});
  // The remote annotation hash last actually observed from the server —
  // the baseline conflict checks compare against. Deliberately NOT the
  // hash of what's about to be uploaded: local always differs from remote
  // the moment there's anything new to save, so comparing against the
  // upload payload itself would flag every ordinary save as a "conflict".
  const lastKnownRemoteHashRef = useRef(null);
  const annotationColorRef = useRef(annotationColor);
  const annotationMenuRef = useRef(null);
  const annotationToolRef = useRef(null);
  const dismissTapPointerIdRef = useRef(null);
  const glyphDragActiveRef = useRef(false);
  const onSaveResultRef = useRef(() => {});
  const renderControlRef = useRef({
    forceRender: () => {},
    refreshCurrentPage: () => {},
  });
  const prevRenderedPageRef = useRef(null);
  const revealPendingRef = useRef(false);
  const displayReadyRef = useRef(false);
  const renderWatchdogRef = useRef(null);
  const renderRemediationAttemptedRef = useRef(false);

  displayReadyRef.current = displayReady;

  const clearRenderWatchdog = () => {
    if (renderWatchdogRef.current) {
      clearTimeout(renderWatchdogRef.current);
      renderWatchdogRef.current = null;
    }
  };

  onSaveResultRef.current = (saved) => {
    if (saved === false) {
      setStorageWarning('Annotations could not be saved locally.');
    } else {
      setStorageWarning('');
    }
  };

  if (!saveAnnotationsRef.current) {
    saveAnnotationsRef.current = createDebouncedSave(400, (saved) => {
      onSaveResultRef.current(saved);
    });
  }

  headerHiddenRef.current = headerHidden;
  currentPageRef.current = currentPage;
  pdfZoomRef.current = pdfZoom;
  annotationColorRef.current = annotationColor;
  annotationMenuRef.current = annotationMenu;
  annotationToolRef.current = annotationTool;
  glyphDragActiveRef.current = glyphDragActive;

  const isTouchAnnotating =
    Boolean(annotationMenu) &&
    (annotationTool === 'pen' || annotationTool === 'eraser');

  const getCurrentPageFrame = () => {
    const slot = slotRefs.current[currentPageRef.current - 1];
    return slot?.querySelector('.viewer-page-frame') ?? null;
  };

  const resetPageScroll = () => {
    const container = containerRef.current;
    if (!container) return;

    const applyScroll = () => {
      container.scrollTop = 0;
      if (pdfZoomRef.current <= 1) {
        container.scrollLeft = 0;
      }
    };

    applyScroll();
    requestAnimationFrame(() => {
      applyScroll();
      requestAnimationFrame(applyScroll);
    });
  };

  resetPageScrollRef.current = resetPageScroll;

  const finishScrollToTopPending = () => {
    if (!scrollToTopPendingRef.current) return;
    scrollToTopPendingRef.current = false;
    resetPageScrollRef.current();
  };

  useLayoutEffect(() => {
    scrollToTopPendingRef.current = true;
    if (pageStart != null) {
      setCurrentPage(pageStart);
    }
    const container = containerRef.current;
    if (container) {
      container.scrollTop = 0;
    }
  }, [url, pageStart, pageEnd]);

  useLayoutEffect(() => {
    if (status !== 'ready') return;
    const container = containerRef.current;
    if (container) {
      container.scrollTop = 0;
    }
  }, [status, url]);

  useEffect(() => {
    if (status !== 'ready') return undefined;

    let cancelled = false;
    requestPersistentStorage();

    void (async () => {
      const record = await loadAnnotations(filename);
      if (cancelled) return;

      const pages = normalizePages(record?.pages);
      pageRastersRef.current = pages;
      setPageAnnotations(pages);
      setAnnotationColor(resolveAnnotationColor(record?.color));
      const localStoredHash = typeof record?.syncHash === 'string' ? record.syncHash : null;
      setStorageWarning('');
      setAnnotationDownloadOffer(null);
      setAnnotationDownloadError('');
      setAnnotationRemoteConflict(null);
      setSaveConflictPrompt(null);
      setSaveConflictError('');

      if (!syncUser) {
        setAnnotationSyncHash(localStoredHash);
        return;
      }

      try {
        const hasLocalAnnotations = Object.values(pages).some((entry) => pageHasLayers(entry));
        const localContentHash = hasLocalAnnotations
          ? (await buildAnnotationSyncPayload(syncFile, pages)).hash
          : EMPTY_ANNOTATION_RASTERS_HASH;

        const remoteCheckHash =
          localStoredHash && localStoredHash === localContentHash ? localStoredHash : undefined;
        const remote = await getAnnotationRasters(syncUser, syncFile, remoteCheckHash, {
          site: syncSite,
        });
        if (cancelled) return;

        if (!remote) {
          lastKnownRemoteHashRef.current = EMPTY_ANNOTATION_RASTERS_HASH;
          setAnnotationSyncHash(localStoredHash);
          setAnnotationSyncPending(Boolean(localStoredHash) && localStoredHash !== localContentHash);
          return;
        }

        lastKnownRemoteHashRef.current = remote.hash;

        if (remote.match || localContentHash === remote.hash) {
          setAnnotationSyncHash(remote.hash);
          setAnnotationSyncPending(false);
          if (remote.hash !== localStoredHash) {
            void persistAnnotationSyncHash(filename, remote.hash);
          }
          return;
        }

        const remoteHasSavedAnnotations =
          !isEmptyAnnotationRastersHash(remote.hash) || remote.rasters.length > 0;
        if (remoteHasSavedAnnotations) {
          setAnnotationSyncHash(null);
          setAnnotationSyncPending(true);
          setAnnotationRemoteConflict(remote);
          // Already asked about this exact remote version and got an
          // answer — don't pop the same question again every load.
          const promptedHash = await getPromptedRemoteHash(filename);
          if (promptedHash !== remote.hash) {
            setAnnotationDownloadOffer(remote);
          }
          return;
        }

        setAnnotationSyncHash(localStoredHash);
        setAnnotationSyncPending(localContentHash !== localStoredHash);
      } catch (err) {
        console.warn('Could not check remote annotations:', err);
        setAnnotationSyncHash(localStoredHash);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [filename, status, syncUser, syncFile, syncSite]);

  // Edits made while offline never got checked against the server at load
  // time, so reconnecting needs its own check — same diff/merge/download
  // offer as arriving on the page would have given, just triggered later.
  useEffect(() => {
    if (!syncUser || status !== 'ready') return undefined;

    const handleOnline = () => {
      if (annotationDownloadOffer || saveConflictPrompt || syncBusy || annotationDownloadBusy) {
        return;
      }

      void (async () => {
        try {
          const pages = pageRastersRef.current;
          const hasLocalAnnotations = Object.values(pages).some((entry) => pageHasLayers(entry));
          const localContentHash = hasLocalAnnotations
            ? (await buildAnnotationSyncPayload(syncFile, pages)).hash
            : EMPTY_ANNOTATION_RASTERS_HASH;

          const remote = await getAnnotationRasters(syncUser, syncFile, undefined, {
            site: syncSite,
          });
          if (!remote) {
            lastKnownRemoteHashRef.current = EMPTY_ANNOTATION_RASTERS_HASH;
            return;
          }
          lastKnownRemoteHashRef.current = remote.hash;

          if (remote.match || remote.hash === localContentHash) {
            setAnnotationSyncHash(remote.hash);
            setAnnotationSyncPending(false);
            setAnnotationRemoteConflict(null);
            void persistAnnotationSyncHash(filename, remote.hash);
            return;
          }

          const remoteHasSavedAnnotations =
            !isEmptyAnnotationRastersHash(remote.hash) || remote.rasters.length > 0;
          if (remoteHasSavedAnnotations) {
            setAnnotationSyncHash(null);
            setAnnotationSyncPending(true);
            setAnnotationRemoteConflict(remote);
            const promptedHash = await getPromptedRemoteHash(filename);
            if (promptedHash !== remote.hash) {
              setAnnotationDownloadOffer(remote);
            }
          }
        } catch (err) {
          console.warn('Could not check remote annotations after reconnecting:', err);
        }
      })();
    };

    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [
    syncUser,
    status,
    syncFile,
    syncSite,
    filename,
    annotationDownloadOffer,
    saveConflictPrompt,
    syncBusy,
    annotationDownloadBusy,
  ]);

  useEffect(() => {
    if (status !== 'ready' || pageCount === 0) return undefined;

    const timeout = window.setTimeout(() => {
      scrollToTopPendingRef.current = false;
    }, 3000);

    return () => window.clearTimeout(timeout);
  }, [status, pageCount, url, pageRange]);

  useEffect(() => {
    if (pageCount === 0) return;
    const { min, max } = navBounds;
    setCurrentPage((prev) => Math.min(Math.max(prev, min), max));
  }, [navBounds, pageCount]);

  useLayoutEffect(() => {
    loadedUrlRef.current = null;
    setStatus('loading');
    setLoadPhase('loading');
    setDisplayReady(false);
    setPageCount(0);
    setPageMediaSizes([]);
    setPageBaseDisplaySizes([]);
    setPdfZoom(1);
    setPageAnnotations({});
    pageRastersRef.current = {};
    lastKnownRemoteHashRef.current = null;
    setAnnotationSyncHash(null);
    setAnnotationSyncPending(false);
    setAnnotationDownloadOffer(null);
    setAnnotationDownloadBusy(false);
    setAnnotationDownloadBusyAction(null);
    setAnnotationDownloadError('');
    setAnnotationRemoteConflict(null);
    setSaveConflictPrompt(null);
    setSaveConflictBusy(false);
    setSaveConflictBusyAction(null);
    setSaveConflictError('');
    setAnnotationMenu(null);
    setGlyphDragActive(false);
    setGlyphDragPreview(null);
    setGlyphDropRequest(null);
    setStorageWarning('');
    setNewPartStart(null);
    setNewPartLabel('');
    setSubpartModalOpen(false);
    setSubpartError('');
    lastPenTapRef.current = null;
    saveAnnotationsRef.current?.cancel();
    scrollToTopPendingRef.current = true;
    canvasRefs.current = [];
    slotRefs.current = [];
    pageBaseDisplaySizesRef.current = [];
    prevRenderedPageRef.current = null;
    revealPendingRef.current = false;
    pdfDocRef.current = null;
    clearRenderWatchdog();
    renderRemediationAttemptedRef.current = false;
    setRenderStuck(false);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [url]);

  useEffect(() => {
    let cancelled = false;

    const loadDocument = async () => {
      if (cancelled) return;

      try {
        const doc = await acquirePdfDocument(url, {
          onPhase: (phase) => {
            if (!cancelled) setLoadPhase(phase);
          },
          loadBytes: loadPdfBytes,
        });
        if (cancelled) return;

        pdfDocRef.current = doc;
        loadedUrlRef.current = url;
        setPageCount(doc.numPages);
        const bounds = bookViewNavBounds(doc.numPages, pageRange);
        setCurrentPage(() => {
          if (pageStart != null) {
            return Math.min(Math.max(pageStart, bounds.min), bounds.max);
          }
          const remembered = getLastPage(filename);
          if (remembered != null) {
            return Math.min(Math.max(remembered, bounds.min), bounds.max);
          }
          return bounds.min;
        });
        setStatus('ready');
        setLoadPhase('rendering');
      } catch (err) {
        if (cancelled) return;
        setStatus('error');
        setErrorMessage(err.message ?? 'Failed to load PDF');
      }
    };

    loadDocument();

    return () => {
      cancelled = true;
      void saveAnnotationsRef.current?.flushNow();
      if (loadedUrlRef.current === url) {
        loadedUrlRef.current = null;
      }
      pdfDocRef.current = null;
      releasePdfDocument(url);
    };
  }, [url, loadPdfBytes, pageRange, filename, pageStart]);

  const pagesToStoragePages = (pages) =>
    Object.fromEntries(
      Object.entries(pages).map(([key, page]) => {
        const layers = Object.fromEntries(
          Object.entries(page.layers ?? {}).map(([layerColor, layer]) => [
            layerColor,
            createLayerRasterRecord(layer.blob),
          ]),
        );
        return [key, createPageLayersRecord(page.width, page.height, layers)];
      }),
    );

  const persistPageAnnotations = (
    pages,
    color = annotationColorRef.current,
    { invalidateSync = false } = {},
  ) => {
    const storagePages = pagesToStoragePages(pages);
    if (invalidateSync) {
      setAnnotationSyncHash(null);
      setAnnotationSyncPending(true);
      void clearAnnotationSyncHash(filename);
    }
    saveAnnotationsRef.current.schedule(
      filename,
      storagePages,
      color,
      invalidateSync ? null : undefined,
    );
  };

  const handleKeepCurrentAnnotations = () => {
    if (annotationDownloadBusy) return;
    if (annotationDownloadOffer) {
      void setPromptedRemoteHash(filename, annotationDownloadOffer.hash);
    }
    setAnnotationDownloadOffer(null);
    setAnnotationDownloadError('');
    // annotationRemoteConflict is intentionally left set — Save will offer
    // merge/overwrite against it rather than clobbering the remote copy.
  };

  const handleDownloadRemoteAnnotations = async () => {
    if (!syncUser || !annotationDownloadOffer || annotationDownloadBusy) return;

    setAnnotationDownloadBusy(true);
    setAnnotationDownloadBusyAction('download');
    setAnnotationDownloadError('');
    try {
      const remote = await downloadRemoteAnnotations(
        syncUser,
        syncFile,
        annotationDownloadOffer,
        { site: syncSite },
      );
      const color = resolveAnnotationColor(remote.color);
      const storagePages = pagesToStoragePages(remote.pages);

      const saved = await saveAnnotations(filename, storagePages, color, remote.hash);
      if (!saved) {
        throw new Error('Annotations could not be saved locally.');
      }

      pageRastersRef.current = remote.pages;
      setPageAnnotations(remote.pages);
      setAnnotationColor(color);
      setAnnotationSyncHash(remote.hash);
      setAnnotationSyncPending(false);
      setAnnotationDownloadOffer(null);
      setAnnotationRemoteConflict(null);
      void setPromptedRemoteHash(filename, remote.hash);
      setToast({ message: 'Annotations downloaded.', tone: 'info' });
    } catch (err) {
      setAnnotationDownloadError(err.message ?? 'Could not download annotations.');
    } finally {
      setAnnotationDownloadBusy(false);
      setAnnotationDownloadBusyAction(null);
    }
  };

  const handleMergeRemoteAnnotations = async () => {
    if (!syncUser || !annotationDownloadOffer || annotationDownloadBusy) return;

    setAnnotationDownloadBusy(true);
    setAnnotationDownloadBusyAction('merge');
    setAnnotationDownloadError('');
    try {
      const remote = await downloadRemoteAnnotations(
        syncUser,
        syncFile,
        annotationDownloadOffer,
        { site: syncSite },
      );
      const mergedPages = await mergeAnnotationPages(pageRastersRef.current, remote.pages);
      const storagePages = pagesToStoragePages(mergedPages);

      // Merged content matches neither hash, so leave the sync hash unset —
      // it still needs to be pushed with Save.
      const saved = await saveAnnotations(filename, storagePages, annotationColorRef.current, null);
      if (!saved) {
        throw new Error('Annotations could not be saved locally.');
      }

      pageRastersRef.current = mergedPages;
      setPageAnnotations(mergedPages);
      setAnnotationSyncHash(null);
      setAnnotationSyncPending(true);
      setAnnotationDownloadOffer(null);
      setAnnotationRemoteConflict(null);
      void setPromptedRemoteHash(filename, remote.hash);
      setToast({ message: 'Annotations merged. Save to sync the combined version.', tone: 'info' });
    } catch (err) {
      setAnnotationDownloadError(err.message ?? 'Could not merge annotations.');
    } finally {
      setAnnotationDownloadBusy(false);
      setAnnotationDownloadBusyAction(null);
    }
  };

  const commitAnnotationSave = async (payload) => {
    await storeAnnotationRasters(
      syncUser,
      syncFile,
      {
        hash: payload.hash,
        color: annotationColorRef.current,
        pages: payload.pages,
        rasters: payload.rasters,
      },
      { site: syncSite },
    );

    const saved = await persistAnnotationSyncHash(filename, payload.hash);
    if (!saved) {
      throw new Error('Annotations could not be saved locally.');
    }
    lastKnownRemoteHashRef.current = payload.hash;
    setAnnotationSyncHash(payload.hash);
    setAnnotationSyncPending(false);
    setToast({ message: 'Annotations saved.', tone: 'info' });
  };

  const handleSyncAnnotations = async () => {
    if (
      !syncUser ||
      syncBusy ||
      saveConflictPrompt ||
      (!hasAnnotations && !annotationSyncPending)
    ) {
      return;
    }

    setSyncBusy(true);
    setStorageWarning('');
    try {
      await saveAnnotationsRef.current.flushNow();
      const payload = await buildAnnotationSyncPayload(syncFile, pageRastersRef.current);

      // Always re-check against the live server, not a remembered diff from
      // whenever the page loaded — edits made offline and saved after
      // reconnecting need this to be fresh, or a stale "no conflict" gets
      // trusted when the remote has actually moved on since.
      const remote = await getAnnotationRasters(syncUser, syncFile, undefined, {
        site: syncSite,
      });
      const remoteHash = remote ? remote.hash : EMPTY_ANNOTATION_RASTERS_HASH;
      const remoteHasContent =
        remote && (!isEmptyAnnotationRastersHash(remote.hash) || remote.rasters.length > 0);

      // Compare against the last hash we actually *observed* from the
      // server, not against the payload we're about to upload — local
      // almost always differs from remote's last-saved state the moment
      // there's something new to save, and that's normal, not a conflict.
      // A real conflict is remote having moved since we last looked.
      const baseline = lastKnownRemoteHashRef.current;
      const remoteMovedSinceBaseline =
        baseline == null ? remoteHash !== payload.hash : remoteHash !== baseline;

      if (remoteHasContent && remoteMovedSinceBaseline) {
        // Already asked about this exact remote version (e.g. "Keep
        // current" on load, or this same version turned up on an earlier
        // Save attempt) — proceed with the already-made decision instead of
        // asking again.
        const promptedHash = await getPromptedRemoteHash(filename);
        if (promptedHash === remoteHash) {
          await commitAnnotationSave(payload);
          setAnnotationRemoteConflict(null);
          return;
        }

        setAnnotationRemoteConflict(remote);
        setSaveConflictPrompt({ payload });
        return;
      }

      await commitAnnotationSave(payload);
      setAnnotationRemoteConflict(null);
    } catch (err) {
      setStorageWarning(err.message ?? 'Could not sync annotations.');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleCancelSaveConflict = () => {
    if (saveConflictBusy) return;
    setSaveConflictPrompt(null);
    setSaveConflictError('');
  };

  const handleOverwriteAnnotations = async () => {
    if (!saveConflictPrompt || saveConflictBusy) return;

    setSaveConflictBusy(true);
    setSaveConflictBusyAction('overwrite');
    setSaveConflictError('');
    try {
      await commitAnnotationSave(saveConflictPrompt.payload);
      setSaveConflictPrompt(null);
      setAnnotationRemoteConflict(null);
    } catch (err) {
      setSaveConflictError(err.message ?? 'Could not save annotations.');
    } finally {
      setSaveConflictBusy(false);
      setSaveConflictBusyAction(null);
    }
  };

  const handleMergeAndSaveAnnotations = async () => {
    if (!saveConflictPrompt || !annotationRemoteConflict || !syncUser || saveConflictBusy) return;

    setSaveConflictBusy(true);
    setSaveConflictBusyAction('merge');
    setSaveConflictError('');
    try {
      const remote = await downloadRemoteAnnotations(
        syncUser,
        syncFile,
        annotationRemoteConflict,
        { site: syncSite },
      );
      const mergedPages = await mergeAnnotationPages(pageRastersRef.current, remote.pages);
      const mergedPayload = await buildAnnotationSyncPayload(syncFile, mergedPages);
      const storagePages = pagesToStoragePages(mergedPages);

      const savedLocally = await saveAnnotations(
        filename,
        storagePages,
        annotationColorRef.current,
        null,
      );
      if (!savedLocally) {
        throw new Error('Annotations could not be saved locally.');
      }

      pageRastersRef.current = mergedPages;
      setPageAnnotations(mergedPages);

      await commitAnnotationSave(mergedPayload);
      setSaveConflictPrompt(null);
      setAnnotationRemoteConflict(null);
    } catch (err) {
      setSaveConflictError(err.message ?? 'Could not merge annotations.');
    } finally {
      setSaveConflictBusy(false);
      setSaveConflictBusyAction(null);
    }
  };

  const handleAnnotationColorChange = (color) => {
    setAnnotationColor(color);
    setAnnotationColorPreference(color);
    persistPageAnnotations(pageRastersRef.current, color);
  };

  const dismissAnnotationMenu = (pointerId = null) => {
    if (pointerId != null) {
      dismissTapPointerIdRef.current = pointerId;
    }
    setGlyphDragActive(false);
    setGlyphDragPreview(null);
    setGlyphDropRequest(null);
    annotationMenuRef.current = null;
    annotationToolRef.current = null;
    setAnnotationMenu(null);
    setAnnotationTool(null);
  };

  const openAnnotationMenuAt = useCallback((clientX, clientY) => {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      return;
    }

    setAnnotationMenu({ clientX, clientY, openId: performance.now() });
  }, []);

  const handleRasterChange = (pageNumber, color, blob, width, height) => {
    const key = String(pageNumber);
    const existing = pageRastersRef.current[key];
    const nextLayers = { ...(existing?.layers ?? {}) };

    if (blob) {
      nextLayers[color] = { blob };
    } else {
      delete nextLayers[color];
    }

    const next = { ...pageRastersRef.current };
    if (Object.keys(nextLayers).length === 0) {
      delete next[key];
    } else {
      next[key] = {
        width,
        height,
        layers: nextLayers,
      };
    }

    pageRastersRef.current = next;
    setPageAnnotations(next);
    persistPageAnnotations(next, undefined, { invalidateSync: true });
  };

  const handleClearCurrentLayer = () => {
    setLayerClearRequest({
      id: createStrokeId(),
      pageNumber: currentPage,
      color: annotationColorRef.current,
    });
  };

  const handleClearCurrentPage = () => {
    const key = String(currentPage);
    if (!pageHasLayers(pageRastersRef.current[key])) {
      return;
    }

    const next = { ...pageRastersRef.current };
    delete next[key];
    pageRastersRef.current = next;
    setPageAnnotations(next);
    persistPageAnnotations(next, undefined, { invalidateSync: true });
  };

  const handleGlyphDragPreview = (preview) => {
    setGlyphDragPreview(preview);
  };

  const handleGlyphDrop = ({ pageNumber, glyphId, x, y, text, chord }) => {
    setGlyphDragPreview(null);
    setGlyphDropRequest({
      id: createStrokeId(),
      pageNumber,
      x,
      y,
      spec: glyphDrawSpecFromDrop({
        glyphId,
        text,
        chord,
        color: annotationColorRef.current,
      }),
    });
  };

  const handlePrint = async () => {
    const doc = pdfDocRef.current;
    if (!doc || printBusy || status !== 'ready' || pageCount === 0) return;

    setPrintBusy(true);
    try {
      const sheets = await buildPrintSheets(
        doc,
        pageCount,
        pageRastersRef.current,
        navBounds.restricted
          ? { pageStart: navBounds.min, pageEnd: navBounds.max }
          : null,
      );

      flushSync(() => {
        setPrintSheets(sheets);
      });

      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });

      const cleanup = () => {
        setPrintSheets(null);
        setPrintBusy(false);
        window.removeEventListener('afterprint', cleanup);
      };
      window.addEventListener('afterprint', cleanup);
      window.print();
    } catch (err) {
      console.error('Print failed:', err);
      setPrintSheets(null);
      setPrintBusy(false);
    }
  };

  const handleDownload = async () => {
    if (!onDownload || downloadBusy) return;

    setDownloadBusy(true);
    try {
      await onDownload();
    } catch (err) {
      console.error('Download failed:', err);
      setErrorMessage(err.message ?? 'Download failed');
    } finally {
      setDownloadBusy(false);
    }
  };

  useLayoutEffect(() => {
    if (status !== 'ready' || pageCount === 0 || !containerRef.current) return;
    if (loadedUrlRef.current !== url) return;

    const container = containerRef.current;
    let cancelled = false;
    let resizeTimer = null;
    let lastContainerWidth = 0;
    let lastContainerHeight = 0;
    let renderAttempts = 0;

    setLoadPhase('rendering');

    const cancelActiveRenders = async () => {
      const tasks = renderTasksRef.current.filter(Boolean);
      renderTasksRef.current = [];
      if (tasks.length === 0) return;

      for (const task of tasks) {
        task.cancel();
      }

      await Promise.all(
        tasks.map((task) =>
          task.promise.catch((err) => {
            if (err?.name !== 'RenderingCancelledException') {
              throw err;
            }
          }),
        ),
      );
    };

    const renderPages = async ({ onlyPage = null } = {}) => {
      const renderId = ++renderIdRef.current;
      const renderUrl = url;

      if (onlyPage == null) {
        revealPendingRef.current = false;
        setDisplayReady(false);
        setLoadPhase('rendering');
        armRenderWatchdog(renderId);
      }

      await cancelActiveRenders();
      if (cancelled || renderId !== renderIdRef.current) return;

      const doc = pdfDocRef.current;
      if (!doc) return;

      const numPages = doc.numPages;
      if (numPages === 0) return;

      const isRenderActive = () =>
        !cancelled &&
        renderId === renderIdRef.current &&
        loadedUrlRef.current === renderUrl &&
        pdfDocRef.current === doc;

      const isBenignRenderError = (err) =>
        err?.name === 'RenderingCancelledException' ||
        String(err?.message ?? '').includes('Invalid page request');

      const availableWidth = container.clientWidth;
      const availableHeight = container.clientHeight;
      if (availableWidth === 0 || availableHeight === 0) {
        if (onlyPage == null && renderAttempts < 5) {
          renderAttempts += 1;
          requestAnimationFrame(queueRender);
        }
        return;
      }

      lastContainerWidth = availableWidth;
      lastContainerHeight = availableHeight;

      const outputScale = window.devicePixelRatio || 1;
      const nextPageMediaSizes = Array.from({ length: numPages });

      const renderOnePage = async (pageNum) => {
        if (!isRenderActive()) return null;
        if (pageNum < 1 || pageNum > numPages) return null;

        const canvas = canvasRefs.current[pageNum - 1];
        if (!canvas) return null;

        let page;
        try {
          page = await doc.getPage(pageNum);
        } catch (err) {
          if (!isRenderActive() || isBenignRenderError(err)) return null;
          console.error('PDF render failed:', err);
          return null;
        }
        if (!isRenderActive()) return null;

        const baseViewport = page.getViewport({ scale: 1 });
        const mediaSize = {
          width: baseViewport.width,
          height: baseViewport.height,
        };
        const scale = Math.min(
          availableWidth / baseViewport.width,
          availableHeight / baseViewport.height,
        );
        const viewport = page.getViewport({ scale });

        const baseWidth = Math.floor(viewport.width);
        const baseHeight = Math.floor(viewport.height);
        pageBaseDisplaySizesRef.current[pageNum - 1] = {
          width: baseWidth,
          height: baseHeight,
        };

        const canvasWidth = Math.floor(viewport.width * outputScale);
        const canvasHeight = Math.floor(viewport.height * outputScale);
        canvas.width = canvasWidth;
        canvas.height = canvasHeight;
        canvas.style.width = `${baseWidth}px`;
        canvas.style.height = `${baseHeight}px`;

        const context = canvas.getContext('2d');
        const renderKey = `${url}|${pageNum}|${canvasWidth}|${canvasHeight}`;
        const cachedRender = getCachedRender(renderKey);

        if (cachedRender) {
          context.drawImage(cachedRender.bitmap, 0, 0);
          return { pageNum, mediaSize };
        }

        const transform =
          outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null;
        const renderTask = page.render({
          canvasContext: context,
          viewport,
          transform,
          canvas,
        });
        renderTasksRef.current[pageNum - 1] = renderTask;

        try {
          await renderTask.promise;
        } catch (err) {
          if (!isRenderActive() || isBenignRenderError(err)) return null;
          console.error('PDF render failed:', err);
          return null;
        } finally {
          renderTasksRef.current[pageNum - 1] = null;
        }

        if (!isRenderActive()) return null;

        try {
          const bitmap = await createImageBitmap(canvas);
          setCachedRender(renderKey, bitmap);
        } catch {
          // Skip caching if the browser cannot retain this bitmap.
        }

        return { pageNum, mediaSize };
      };

      const results = await Promise.all(
        Array.from({ length: numPages }, (_, index) => {
          const pageNum = index + 1;
          const bounds = bookViewNavBounds(numPages, pageRange);
          if (pageNum < bounds.min || pageNum > bounds.max) return null;
          if (onlyPage != null && pageNum !== onlyPage) return null;
          return renderOnePage(pageNum);
        }),
      );
      const renderedCount = results.filter(Boolean).length;

      for (const result of results) {
        if (!result) continue;
        nextPageMediaSizes[result.pageNum - 1] = result.mediaSize;
      }

      if (scrollToTopPendingRef.current && onlyPage == null) {
        container.scrollTop = 0;
      }

      if (cancelled || renderId !== renderIdRef.current) return;

      if (renderedCount > 0) {
        setPageMediaSizes((prev) => {
          if (onlyPage == null) return nextPageMediaSizes;
          const merged = [...prev];
          for (const result of results) {
            if (!result) continue;
            merged[result.pageNum - 1] = result.mediaSize;
          }
          return merged;
        });
        setPageBaseDisplaySizes([...pageBaseDisplaySizesRef.current]);
        // Reveal only after React commits these sizes and layout is measured.
        if (onlyPage == null) {
          revealPendingRef.current = true;
        }
      }

      if (
        renderedCount === 0 &&
        onlyPage == null &&
        !cancelled &&
        renderId === renderIdRef.current
      ) {
        if (renderAttempts < 5) {
          renderAttempts += 1;
          requestAnimationFrame(queueRender);
        } else {
          scrollToTopPendingRef.current = false;
        }
      }
    };

    let renderChain = Promise.resolve();
    const queueRender = () => {
      renderChain = renderChain
        .then(() => renderPages())
        .catch((err) => {
          if (String(err?.message ?? '').includes('Invalid page request')) return;
          console.error('PDF render failed:', err);
        });
    };

    const scheduleRender = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (width === 0 || height === 0) {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(scheduleRender, 100);
        return;
      }
      if (width === lastContainerWidth && height === lastContainerHeight) return;

      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(queueRender, 100);
    };

    const forceRender = () => {
      lastContainerWidth = 0;
      lastContainerHeight = 0;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(queueRender, 100);
    };

    const handleStuckRender = (targetRenderId) => {
      if (cancelled || targetRenderId !== renderIdRef.current) return;
      if (loadedUrlRef.current !== url || displayReadyRef.current) return;

      if (renderRemediationAttemptedRef.current) {
        console.warn('[pdf] render watchdog: retry also stalled, offering reload', url);
        setRenderStuck(true);
        void probeWorkerHealth(url).then((alive) => {
          if (alive === null) {
            console.warn('[pdf] worker probe: inconclusive — no other document cached to test against');
          } else if (alive) {
            console.warn(
              '[pdf] worker probe: responded fine — stall looks specific to this document/page, not a dead worker',
              url,
            );
          } else {
            console.error('[pdf] worker probe: unresponsive — the shared pdf.js worker appears dead', url);
          }
        });
        return;
      }

      console.warn('[pdf] render watchdog: no frame after', RENDER_WATCHDOG_MS, 'ms — retrying with fresh canvases', url);
      renderRemediationAttemptedRef.current = true;
      // Invalidate the stalled pass's renderId *now*, not when the next
      // renderPages() call happens to start (which forceRender delays by
      // ~100ms). Otherwise the old pass — still running in the background,
      // never actually cancelled since it has no render task tracked yet —
      // can finish on its own just after this point, still see itself as
      // "current", and reset renderRemediationAttemptedRef via the success
      // path. The next watchdog tick then wrongly treats itself as a first
      // failure again, forever, instead of ever reaching "give up".
      renderIdRef.current += 1;
      clearRenderCacheForUrl(url);
      setCanvasEpoch((epoch) => epoch + 1);
      // Give React a tick to commit the fresh <canvas> nodes (from the
      // bumped epoch's key change) before rendering into them.
      requestAnimationFrame(() => requestAnimationFrame(forceRender));
    };

    const armRenderWatchdog = (targetRenderId) => {
      clearRenderWatchdog();
      renderWatchdogRef.current = setTimeout(() => {
        renderWatchdogRef.current = null;
        handleStuckRender(targetRenderId);
      }, RENDER_WATCHDOG_MS);
    };

    const refreshCurrentPage = () => {
      renderChain = renderChain
        .then(() => renderPages({ onlyPage: currentPageRef.current }))
        .catch((err) => {
          if (String(err?.message ?? '').includes('Invalid page request')) return;
          console.error('PDF render failed:', err);
        });
    };

    renderControlRef.current = { forceRender, refreshCurrentPage };

    lastContainerWidth = container.clientWidth;
    lastContainerHeight = container.clientHeight;
    requestAnimationFrame(queueRender);

    const observer = new ResizeObserver(scheduleRender);
    observer.observe(container);

    return () => {
      renderControlRef.current = {
        forceRender: () => {},
        refreshCurrentPage: () => {},
      };
      cancelled = true;
      revealPendingRef.current = false;
      setDisplayReady(false);
      clearRenderWatchdog();
      clearTimeout(resizeTimer);
      renderIdRef.current += 1;
      observer.disconnect();
      for (const task of renderTasksRef.current) {
        task?.cancel();
      }
      renderTasksRef.current = [];
    };
  }, [status, pageCount, url, pageRange]);

  useLayoutEffect(() => {
    if (!revealPendingRef.current) return;
    if (status !== 'ready' || pageCount === 0) return;

    const size = pageBaseDisplaySizes[currentPageRef.current - 1];
    if (!size?.width || !size?.height) return;

    const container = containerRef.current;
    if (container) {
      container.scrollTop = 0;
      if (pdfZoomRef.current <= 1) {
        container.scrollLeft = 0;
      }
    }

    resetPageScrollRef.current();
    if (scrollToTopPendingRef.current) {
      finishScrollToTopPending();
    } else if (headerHiddenRef.current) {
      resetPageScrollRef.current();
    }

    revealPendingRef.current = false;
    setDisplayReady(true);
    clearRenderWatchdog();
    renderRemediationAttemptedRef.current = false;
    setRenderStuck(false);
  }, [status, pageCount, pageBaseDisplaySizes]);

  useEffect(() => {
    if (status !== 'ready' || !displayReady) return undefined;

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        renderControlRef.current.forceRender();
      }
    };

    const onOrientationChange = () => {
      renderControlRef.current.forceRender();
    };

    const onPageShow = (event) => {
      if (event.persisted) {
        renderControlRef.current.forceRender();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('orientationchange', onOrientationChange);
    window.addEventListener('pageshow', onPageShow);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('orientationchange', onOrientationChange);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [status, displayReady]);

  useEffect(() => {
    if (status !== 'ready' || !displayReady) return;
    const prev = prevRenderedPageRef.current;
    prevRenderedPageRef.current = currentPage;
    if (prev == null || prev === currentPage) return;
    renderControlRef.current.refreshCurrentPage();
  }, [currentPage, status, displayReady]);

  useEffect(() => {
    // loadedUrlRef only matches `url` once the doc for THIS url has finished
    // loading — guards against a transitional render where `filename` has
    // already updated to the next doc but `status`/`currentPage` are still
    // the previous doc's (the reset that clears them runs in a layout effect
    // that hasn't fired yet), which would otherwise save the old page number
    // under the new file's key.
    if (status !== 'ready' || pageRange || loadedUrlRef.current !== url) return;
    setLastPage(filename, currentPage);
  }, [filename, currentPage, status, pageRange, url]);

  useEffect(() => {
    if (pageCount === 0) return;
    const { min, max } = navBounds;
    setCurrentPage((prev) => Math.min(Math.max(prev, min), max));
  }, [navBounds, pageCount]);

  useEffect(() => {
    if (status !== 'ready' || pageCount === 0) return;

    const container = containerRef.current;
    if (!container) return;

    const goToPage = (pageNumber) => {
      const { min, max } = navBoundsRef.current;
      const next = Math.min(Math.max(pageNumber, min), max);
      scrollToTopPendingRef.current = false;
      resetPageScrollRef.current();
      setCurrentPage(next);
    };

    const goToPrev = () => {
      goToPage(currentPageRef.current - 1);
    };

    const goToNext = () => {
      goToPage(currentPageRef.current + 1);
    };

    const goToStart = () => {
      goToPage(navBoundsRef.current.min);
    };

    const goToEnd = () => {
      goToPage(navBoundsRef.current.max);
    };

    navigationRef.current = { goToPrev, goToNext };

    const onScroll = () => {
      if (scrollToTopPendingRef.current) {
        if (container.scrollTop !== 0) {
          container.scrollTop = 0;
        }
        return;
      }
      penScrollLockRef.current?.restoreScroll();
    };

    const onKeyDown = (event) => {
      if (
        event.key !== 'PageDown' &&
        event.key !== 'PageUp' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return;
      }

      event.preventDefault();

      if (event.key === 'PageDown') {
        goToNext();
      } else if (event.key === 'PageUp') {
        goToPrev();
      } else if (event.key === 'Home') {
        goToStart();
      } else {
        goToEnd();
      }
    };

    container.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('keydown', onKeyDown);

    const TAP_MOVE_THRESHOLD = 10;
    const LONG_PRESS_MS = 500;
    let tapStartX = null;
    let tapStartY = null;
    let longPressTimer = null;
    let longPressTriggered = false;

    const clearLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const onPointerDown = (event) => {
      if (event.pointerType === 'pen') return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (annotationMenuRef.current) return;

      longPressTriggered = false;
      tapStartX = event.clientX;
      tapStartY = event.clientY;

      if (event.pointerType === 'touch') {
        clearLongPress();
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          longPressTriggered = true;
          const clientX = tapStartX;
          const clientY = tapStartY;
          tapStartX = null;
          tapStartY = null;
          openAnnotationMenuAt(clientX, clientY);
        }, LONG_PRESS_MS);
      }
    };

    const onPointerMove = (event) => {
      if (!longPressTimer || tapStartX == null || tapStartY == null) return;
      if (event.pointerType !== 'touch') return;

      const dx = Math.abs(event.clientX - tapStartX);
      const dy = Math.abs(event.clientY - tapStartY);
      if (dx > TAP_MOVE_THRESHOLD || dy > TAP_MOVE_THRESHOLD) {
        clearLongPress();
      }
    };

    const onPointerUp = (event) => {
      clearLongPress();

      if (longPressTriggered) {
        longPressTriggered = false;
        tapStartX = null;
        tapStartY = null;
        return;
      }

      if (event.pointerId === dismissTapPointerIdRef.current) {
        dismissTapPointerIdRef.current = null;
        tapStartX = null;
        tapStartY = null;
        return;
      }

      if (annotationMenuRef.current) {
        tapStartX = null;
        tapStartY = null;
        return;
      }

      if (navBounds.min >= navBounds.max || tapStartX == null || tapStartY == null) return;
      if (event.pointerType === 'pen') return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (isPinchingRef.current) return;

      const dx = Math.abs(event.clientX - tapStartX);
      const dy = Math.abs(event.clientY - tapStartY);
      tapStartX = null;
      tapStartY = null;

      if (dx > TAP_MOVE_THRESHOLD || dy > TAP_MOVE_THRESHOLD) return;

      const frame = getCurrentPageFrame();
      const rect = (frame ?? container).getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) return;

      const EDGE_FRACTION = 0.1;
      const yRatio = (event.clientY - rect.top) / rect.height;
      if (yRatio <= EDGE_FRACTION) {
        goToStart();
        return;
      }
      if (yRatio >= 1 - EDGE_FRACTION) {
        goToEnd();
        return;
      }

      if (event.clientX - rect.left < rect.width / 2) {
        goToPrev();
      } else {
        goToNext();
      }
    };

    const onPointerCancel = () => {
      clearLongPress();
      longPressTriggered = false;
      tapStartX = null;
      tapStartY = null;
    };

    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerCancel);

    const onContextMenu = (event) => {
      if (!event.target.closest('.viewer-page-frame')) return;

      event.preventDefault();
      event.stopPropagation();
      if (annotationMenuRef.current) {
        dismissAnnotationMenu();
        return;
      }
      openAnnotationMenuAt(event.clientX, event.clientY);
    };

    container.addEventListener('contextmenu', onContextMenu, { capture: true });

    const resizeObserver = new ResizeObserver(() => {
      if (scrollToTopPendingRef.current) {
        if (container.scrollTop !== 0) {
          container.scrollTop = 0;
        }
        return;
      }
      if (headerHiddenRef.current) {
        resetPageScrollRef.current();
      }
    });
    resizeObserver.observe(container);

    return () => {
      clearLongPress();
      container.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKeyDown);
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerCancel);
      container.removeEventListener('contextmenu', onContextMenu, { capture: true });
      resizeObserver.disconnect();
    };
  }, [status, pageCount, navBounds, openAnnotationMenuAt]);

  useEffect(() => {
    if (status !== 'ready') return undefined;

    const container = containerRef.current;
    if (!container) return undefined;

    penScrollLockRef.current?.destroy();
    penScrollLockRef.current = createPenScrollLock(container, () => {
      if (glyphDragActiveRef.current) return false;
      if (!annotationMenuRef.current) return false;
      const tool = annotationToolRef.current;
      return tool === 'pen' || tool === 'eraser';
    });

    return () => {
      penScrollLockRef.current?.destroy();
      penScrollLockRef.current = null;
    };
  }, [status]);

  useLayoutEffect(() => {
    if (status !== 'ready') return;

    const pending = pendingZoomScrollRef.current;
    if (!pending) return;
    pendingZoomScrollRef.current = null;

    const container = containerRef.current;
    const frame = getCurrentPageFrame();
    if (!container || !frame) return;

    const frameRect = frame.getBoundingClientRect();
    const pointX = frameRect.left + pending.pageX * pending.newZoom;
    const pointY = frameRect.top + pending.pageY * pending.newZoom;

    container.scrollLeft = Math.min(
      Math.max(0, container.scrollLeft + pointX - pending.clientX),
      Math.max(0, container.scrollWidth - container.clientWidth),
    );
    container.scrollTop = Math.min(
      Math.max(0, container.scrollTop + pointY - pending.clientY),
      Math.max(0, container.scrollHeight - container.clientHeight),
    );
  }, [pdfZoom, status]);

  useEffect(() => {
    if (status !== 'ready') return;

    const container = containerRef.current;
    if (!container) return;

    const MIN_ZOOM = 1;
    const MAX_ZOOM = 4;

    const clampZoom = (value) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));

    const getTouchDistance = (touches) => {
      const dx = touches[0].clientX - touches[1].clientX;
      const dy = touches[0].clientY - touches[1].clientY;
      return Math.hypot(dx, dy);
    };

    const getTouchMidpoint = (touches) => ({
      x: (touches[0].clientX + touches[1].clientX) / 2,
      y: (touches[0].clientY + touches[1].clientY) / 2,
    });

    const applyZoomAtFocalPoint = (newZoom, clientX, clientY) => {
      const oldZoom = pdfZoomRef.current;
      const clampedZoom = clampZoom(newZoom);
      if (clampedZoom === oldZoom) return;

      const frame = getCurrentPageFrame();
      if (!frame) return;

      const frameRect = frame.getBoundingClientRect();
      if (frameRect.width === 0 || frameRect.height === 0) return;

      pendingZoomScrollRef.current = {
        clientX,
        clientY,
        pageX: (clientX - frameRect.left) / oldZoom,
        pageY: (clientY - frameRect.top) / oldZoom,
        newZoom: clampedZoom,
      };
      pdfZoomRef.current = clampedZoom;
      setPdfZoom(clampedZoom);
    };

    let pinchStartDistance = 0;
    let pinchStartZoom = 1;
    let wheelAccumulator = 0;
    let wheelPageCooldown = false;
    const WHEEL_THRESHOLD = 80;
    const WHEEL_PAGE_COOLDOWN_MS = 350;

    const tryChangePage = (direction) => {
      if (wheelPageCooldown) return;
      wheelPageCooldown = true;
      window.setTimeout(() => {
        wheelPageCooldown = false;
      }, WHEEL_PAGE_COOLDOWN_MS);

      if (direction > 0) {
        navigationRef.current.goToNext();
      } else {
        navigationRef.current.goToPrev();
      }
    };

    const onWheel = (event) => {
      if (event.ctrlKey) {
        event.preventDefault();
        const newZoom = pdfZoomRef.current - event.deltaY * 0.001;
        applyZoomAtFocalPoint(newZoom, event.clientX, event.clientY);
        return;
      }

      if (
        scrollToTopPendingRef.current ||
        annotationMenuRef.current ||
        glyphDragActiveRef.current ||
        navBounds.min >= navBounds.max
      ) {
        return;
      }

      const zoom = pdfZoomRef.current;

      if (zoom > 1) {
        const atTop = container.scrollTop <= 0;
        const atBottom =
          container.scrollTop + container.clientHeight >= container.scrollHeight - 1;

        if (event.deltaY > 0 && atBottom) {
          event.preventDefault();
          tryChangePage(1);
        } else if (event.deltaY < 0 && atTop) {
          event.preventDefault();
          tryChangePage(-1);
        }
        return;
      }

      event.preventDefault();
      wheelAccumulator += event.deltaY;
      if (Math.abs(wheelAccumulator) < WHEEL_THRESHOLD) return;

      tryChangePage(wheelAccumulator > 0 ? 1 : -1);
      wheelAccumulator = 0;
    };

    const onTouchStart = (event) => {
      if (event.touches.length !== 2) return;
      isPinchingRef.current = true;
      pinchStartDistance = getTouchDistance(event.touches);
      pinchStartZoom = pdfZoomRef.current;
    };

    const onTouchMove = (event) => {
      if (event.touches.length !== 2 || pinchStartDistance === 0) return;
      event.preventDefault();
      const distance = getTouchDistance(event.touches);
      const newZoom = pinchStartZoom * (distance / pinchStartDistance);
      const { x, y } = getTouchMidpoint(event.touches);
      applyZoomAtFocalPoint(newZoom, x, y);
    };

    const onTouchEnd = (event) => {
      if (event.touches.length >= 2) return;
      pinchStartDistance = 0;
      if (event.touches.length === 0) {
        isPinchingRef.current = false;
        if (pdfZoomRef.current <= 1) {
          resetPageScrollRef.current();
        }
      }
    };

    container.addEventListener('touchstart', onTouchStart, { passive: true });
    container.addEventListener('touchmove', onTouchMove, { passive: false });
    container.addEventListener('touchend', onTouchEnd, { passive: true });
    container.addEventListener('touchcancel', onTouchEnd, { passive: true });
    container.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', onTouchEnd);
      container.removeEventListener('touchcancel', onTouchEnd);
      container.removeEventListener('wheel', onWheel);
    };
  }, [status, pageCount, navBounds]);

  useLayoutEffect(() => {
    if (status !== 'ready' || pageCount === 0) return;
    resetPageScrollRef.current();
  }, [headerHidden, footerHidden, status, pageCount]);

  useLayoutEffect(() => {
    if (status !== 'ready' || pageCount === 0 || !displayReady) {
      setPageNavLeft(null);
      return;
    }

    if (headerHidden) {
      setPageNavLeft(null);
      return;
    }

    const toolbar = toolbarRef.current;
    const start = toolbarStartRef.current;
    const end = toolbarEndRef.current;
    const nav = pageNavRef.current;
    const chrome = toolbar?.closest('.viewer-chrome');
    if (!toolbar || !start || !nav || !chrome) return;

    const gap = 12;
    const pushPadding = 8;

    const updatePageNavPosition = () => {
      const originLeft = chrome.getBoundingClientRect().left;
      const toolbarRect = toolbar.getBoundingClientRect();
      const toolbarOffset = toolbarRect.left - originLeft;
      const toolbarWidth = toolbarRect.width;
      const navWidth = nav.getBoundingClientRect().width;
      const clusterRight = start.getBoundingClientRect().right - originLeft;
      const endLeft = end
        ? end.getBoundingClientRect().left - originLeft
        : toolbarOffset + toolbarWidth;

      const idealLeft = toolbarOffset + (toolbarWidth - navWidth) / 2;
      const minLeft = clusterRight + gap + pushPadding;
      const maxLeft = endLeft - gap - navWidth;

      let left = idealLeft;
      if (maxLeft >= minLeft) {
        left = Math.min(Math.max(left, minLeft), maxLeft);
      } else {
        left = maxLeft;
      }

      setPageNavLeft(left);
    };

    updatePageNavPosition();

    const observer = new ResizeObserver(() => {
      requestAnimationFrame(updatePageNavPosition);
    });
    observer.observe(toolbar);
    observer.observe(start);
    if (end) observer.observe(end);
    observer.observe(nav);
    const partNav = start.querySelector('.viewer-part-nav');
    if (partNav) observer.observe(partNav);

    return () => observer.disconnect();
  }, [headerHidden, status, pageCount, displayReady, pdfs, filename, canCreateSubpart]);

  const resetNewPart = useCallback(() => {
    setNewPartStart(null);
    setNewPartLabel('');
    setSubpartModalOpen(false);
    setSubpartError('');
  }, []);

  useEffect(() => {
    if (!canCreateSubpart) return undefined;

    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || subpartBusy) return;
      if (newPartStart == null && !subpartModalOpen) return;
      event.preventDefault();
      resetNewPart();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canCreateSubpart, newPartStart, subpartModalOpen, subpartBusy, resetNewPart]);

  useEffect(() => {
    if (pageStart == null) return;
    resetNewPart();
  }, [pageStart, resetNewPart]);

  const handleNewPartButton = () => {
    if (newPartStart == null) {
      setNewPartStart(currentPage);
      setSubpartError('');
      setSubpartModalOpen(true);
      return;
    }

    if (!newPartLabel) return;

    void handleSubpartConfirm({
      part: newPartLabel,
      pageStart: Math.min(newPartStart, currentPage),
      pageEnd: Math.max(newPartStart, currentPage),
    });
  };

  const handleBeginSubpart = ({ part }) => {
    setNewPartLabel(part);
    setSubpartModalOpen(false);
    setSubpartError('');
  };

  const handleSubpartConfirm = async ({ part, pageStart: rangeStart, pageEnd: rangeEnd }) => {
    if (!onCreateSubpart) return;

    setSubpartBusy(true);
    setSubpartError('');
    try {
      await onCreateSubpart({ part, pageStart: rangeStart, pageEnd: rangeEnd });
      resetNewPart();
    } catch (createError) {
      setSubpartError(createError.message);
      setSubpartModalOpen(true);
    } finally {
      setSubpartBusy(false);
    }
  };

  const showLoading =
    status === 'loading' || (status === 'ready' && !displayReady);

  return (
    <div className="viewer-page">
      <div className={`viewer-chrome${headerHidden ? ' is-collapsed' : ''}`}>
        <header className="viewer-header">
          <div className="viewer-toolbar" ref={toolbarRef}>
            <div className="viewer-toolbar-start" ref={toolbarStartRef}>
              <Link to={backTo}>&larr; {backLabel}</Link>
              {(pdfs.length > 0 || showNewPartButton) && (
                <div className="viewer-part-nav">
                  {pdfs.length > 0 && (
                    <PdfLinkList
                      pdfs={pdfs}
                      currentFile={currentFile}
                      sectionId={sectionId}
                      pageStart={pageStart}
                      pageEnd={pageEnd}
                      viewState={viewState}
                      viewPrefix={backTo}
                    />
                  )}
                  {showNewPartButton && (
                    <button
                      type="button"
                      className={`viewer-new-part-btn${newPartStart != null ? ' is-active' : ''}`}
                      onClick={handleNewPartButton}
                      disabled={
                        subpartBusy ||
                        status !== 'ready' ||
                        (newPartStart != null && !newPartLabel)
                      }
                      aria-pressed={newPartStart != null}
                    >
                      {newPartStart == null ? 'new part' : newPartLabel}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="viewer-toolbar-end" ref={toolbarEndRef}>
              {showSyncButton && (
                <button
                  type="button"
                  className="viewer-annotation-sync"
                  onClick={() => void handleSyncAnnotations()}
                  disabled={syncBusy}
                  title="Save annotations"
                  aria-label={syncBusy ? 'Saving annotations' : 'Save annotations'}
                  aria-busy={syncBusy || undefined}
                >
                  <SyncIcon />
                </button>
              )}
              <button
                type="button"
                className="viewer-annotation-help"
                onClick={() => setAnnotationHelpOpen(true)}
                title="Information"
                aria-label="Information"
              >
                ?
              </button>
              <button
                type="button"
                className="viewer-print-button"
                onClick={() => void handlePrint()}
                disabled={printBusy}
                title="Print with annotations"
                aria-label={printBusy ? 'Preparing print with annotations' : 'Print with annotations'}
                aria-busy={printBusy || undefined}
              >
                <PrintIcon />
              </button>
              {onDownload ? (
                <button
                  type="button"
                  className="viewer-download-link"
                  onClick={() => void handleDownload()}
                  disabled={downloadBusy}
                  title="Download PDF"
                  aria-label={downloadBusy ? 'Downloading PDF' : 'Download PDF'}
                  aria-busy={downloadBusy || undefined}
                >
                  <DownloadIcon />
                </button>
              ) : (
                downloadLink && (
                  <a
                    href={downloadLink}
                    download={downloadName}
                    className="viewer-download-link"
                    title="Download PDF"
                    aria-label="Download PDF"
                  >
                    <DownloadIcon />
                  </a>
                )
              )}
            </div>
          </div>
        </header>
        {status === 'ready' && pageCount > 0 && displayReady && (
          <div
            className={`viewer-page-nav${headerHidden ? ' is-floating' : ''}`}
            ref={pageNavRef}
            style={
              !headerHidden && pageNavLeft != null
                ? { left: `${pageNavLeft}px`, transform: 'translateY(-50%)' }
                : undefined
            }
          >
            {!headerHidden && (
              <button
                type="button"
                className="viewer-page-arrow"
                onClick={() => navigationRef.current.goToPrev()}
                disabled={currentPage <= navBounds.min}
                aria-label="Previous page"
              >
                <ChevronIcon direction="left" />
              </button>
            )}
            <div
              className="viewer-page-indicator"
              aria-label={
                navBounds.restricted
                  ? `Page ${currentPage - navBounds.min + 1} of ${
                      navBounds.max - navBounds.min + 1
                    } (pages ${navBounds.min}–${navBounds.max})`
                  : `Page ${currentPage} of ${pageCount}`
              }
            >
              <span className="viewer-page-current">
                {navBounds.restricted
                  ? currentPage - navBounds.min + 1
                  : currentPage}
              </span>
              <span className="viewer-page-separator" aria-hidden="true">
                /
              </span>
              <span className="viewer-page-total">
                {navBounds.restricted
                  ? navBounds.max - navBounds.min + 1
                  : pageCount}
              </span>
            </div>
            {!headerHidden && (
              <button
                type="button"
                className="viewer-page-arrow"
                onClick={() => navigationRef.current.goToNext()}
                disabled={currentPage >= navBounds.max}
                aria-label="Next page"
              >
                <ChevronIcon direction="right" />
              </button>
            )}
          </div>
        )}
        <button
          type="button"
          className="viewer-header-tab"
          onClick={() => setHeaderHidden((hidden) => !hidden)}
          aria-label={headerHidden ? 'Show toolbar' : 'Hide toolbar'}
          aria-expanded={!headerHidden}
        >
          <ChevronIcon direction={headerHidden ? 'down' : 'up'} />
        </button>
      </div>
      {storageWarning && (
        <p className="viewer-storage-warning" role="status">
          {storageWarning}
        </p>
      )}
      <div
        className={`viewer-content${headerHidden ? ' is-header-hidden' : ''}${
          isTouchAnnotating ? ' is-touch-annotating' : ''
        }${pdfZoom > 1 ? ' is-zoomed' : ''}${
          showLoading ? ' is-loading' : ''
        }`}
        ref={containerRef}
      >
        {showLoading && (
          <p className="viewer-status" role="status" aria-live="polite">
            {loadStatusMessage(loadPhase)}
            {renderStuck && (
              <>
                <br />
                <button
                  type="button"
                  className="viewer-status-reload"
                  onClick={() => window.location.reload()}
                >
                  Still stuck — reload
                </button>
              </>
            )}
          </p>
        )}
        {status === 'error' && (
          <p className="viewer-status viewer-status-error">{errorMessage}</p>
        )}
        {status === 'ready' && (
          <div
            className={`viewer-zoom-surface${
              displayReady ? '' : ' is-preparing'
            }`}
          >
            {Array.from({ length: pageCount }, (_, index) => {
              const pageNumber = index + 1;
              if (pageNumber < navBounds.min || pageNumber > navBounds.max) {
                return null;
              }
              const isCurrent = pageNumber === currentPage;
              const pageLayers = normalizePageEntry(
                pageAnnotations[String(pageNumber)],
              );
              const baseSize = pageBaseDisplaySizes[index];
              const pageZoom = isCurrent ? pdfZoom : 1;
              const scaledWidth = baseSize
                ? Math.floor(baseSize.width * pageZoom)
                : undefined;
              const scaledHeight = baseSize
                ? Math.floor(baseSize.height * pageZoom)
                : undefined;

              return (
              <div
                className={`viewer-page-slot${isCurrent ? ' is-current' : ''}`}
                key={`${canvasEpoch}-${index}`}
                aria-hidden={!isCurrent}
                ref={(element) => {
                  slotRefs.current[index] = element;
                }}
              >
                <div
                  className="viewer-page-scaler"
                  style={
                    scaledWidth && scaledHeight
                      ? { width: scaledWidth, height: scaledHeight }
                      : undefined
                  }
                >
                  <div
                    className="viewer-page-frame"
                    data-page-number={pageNumber}
                    style={
                      baseSize
                        ? {
                            width: baseSize.width,
                            height: baseSize.height,
                            transform: `scale(${pageZoom})`,
                          }
                        : undefined
                    }
                  >
                  <canvas
                    ref={(element) => {
                      canvasRefs.current[index] = element;
                    }}
                  />
                  <AnnotationOverlay
                    pageNumber={pageNumber}
                    pageLayers={pageLayers}
                    pageMediaSize={pageMediaSizes[index] ?? null}
                    glyphPreview={glyphDragPreview}
                    glyphDropRequest={glyphDropRequest}
                    layerClearRequest={layerClearRequest}
                    annotationColor={annotationColor}
                    annotationTool={annotationTool}
                    isAnnotationMenuOpen={Boolean(annotationMenu) && isCurrent}
                    menuPointerActive={Boolean(annotationMenu) && isCurrent}
                    touchDrawActive={isTouchAnnotating && isCurrent}
                    isGlyphDragActive={glyphDragActive && isCurrent}
                    lastPenTapRef={lastPenTapRef}
                    onRasterChange={handleRasterChange}
                    onOpenMenu={openAnnotationMenuAt}
                    onDismissMenu={dismissAnnotationMenu}
                  />
                </div>
                </div>
              </div>
              );
            })}
          </div>
        )}
      </div>
      {sectionPieces.length > 0 && (
        <div className={`viewer-footer-chrome${footerHidden ? ' is-collapsed' : ''}`}>
          <footer className="viewer-footer">
            <div className="viewer-toolbar viewer-footer-toolbar">
              <div className="viewer-toolbar-start">
                <div className="viewer-section-nav">
                {sectionPieces.map((entry) => {
                  const className = `pdf-link${entry.isCurrent ? ' pdf-link-active' : ''}`;

                  if (entry.isCurrent) {
                    return (
                      <span
                        key={entry.title}
                        className={className}
                        aria-current="page"
                      >
                        {entry.title}
                      </span>
                    );
                  }

                  const file = pdfFileForPiece(
                    entry.pdfs,
                    getPieceLabelPreference(entry.pieceKey),
                    currentLabel,
                  );
                  if (!file) return null;

                  return (
                    <Link
                      key={entry.title}
                      className={className}
                      to={viewPath(file, viewContext, sectionId)}
                      state={viewState}
                    >
                      {entry.title}
                    </Link>
                  );
                })}
                </div>
              </div>
              {sectionTitle && (
                <div className="viewer-toolbar-end viewer-section-label">
                  {sectionTitle}
                </div>
              )}
            </div>
          </footer>
          <button
            type="button"
            className="viewer-footer-tab"
            onClick={() => setFooterHidden((hidden) => !hidden)}
            aria-label={footerHidden ? 'Show section navigation' : 'Hide section navigation'}
            aria-expanded={!footerHidden}
          >
            <ChevronIcon direction={footerHidden ? 'up' : 'down'} />
          </button>
        </div>
      )}
      <AnnotationMenu
        anchor={annotationMenu}
        pdfZoom={pdfZoom}
        annotationColor={annotationColor}
        onAnnotationColorChange={handleAnnotationColorChange}
        onClose={dismissAnnotationMenu}
        annotationTool={annotationTool}
        onAnnotationToolChange={setAnnotationTool}
        onGlyphDrop={handleGlyphDrop}
        onGlyphDragPreview={handleGlyphDragPreview}
        onClearPage={handleClearCurrentPage}
        onClearLayer={handleClearCurrentLayer}
        onGlyphDragChange={setGlyphDragActive}
      />
      <AnnotationHelpModal
        open={annotationHelpOpen}
        onClose={() => setAnnotationHelpOpen(false)}
      />
      <AnnotationDownloadModal
        open={Boolean(annotationDownloadOffer)}
        filename={currentFile}
        busy={annotationDownloadBusy}
        busyAction={annotationDownloadBusyAction}
        error={annotationDownloadError}
        onKeepCurrent={handleKeepCurrentAnnotations}
        onMerge={handleMergeRemoteAnnotations}
        onDownload={handleDownloadRemoteAnnotations}
      />
      <AnnotationSaveConflictModal
        open={Boolean(saveConflictPrompt)}
        filename={currentFile}
        busy={saveConflictBusy}
        busyAction={saveConflictBusyAction}
        error={saveConflictError}
        onCancel={handleCancelSaveConflict}
        onMerge={handleMergeAndSaveAnnotations}
        onOverwrite={handleOverwriteAnnotations}
      />
      {canCreateSubpart && (
        <BookNewSubpartModal
          flow="viewer-begin"
          open={subpartModalOpen}
          filename={currentFile}
          busy={subpartBusy}
          error={subpartError}
          initialPart={newPartLabel}
          onCancel={() => {
            if (!subpartBusy) resetNewPart();
          }}
          onConfirm={handleBeginSubpart}
        />
      )}
      {printSheets && (
        <div className="viewer-print-sheets" aria-hidden="true">
          <style>{printPageStyle}</style>
          {printSheets.map((sheet, index) => (
            <div className="viewer-print-sheet" key={index}>
              <img src={sheet.src} alt="" width={sheet.width} height={sheet.height} />
            </div>
          ))}
        </div>
      )}
      <Toast message={toast?.message} tone={toast?.tone} onDismiss={() => setToast(null)} />
    </div>
  );
}
