import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import ExternalLinkIcon from './ExternalLinkIcon.jsx';

const DONATE_URL = 'https://www.zeffy.com/en-US/donation-form/support-the-njgo-alliance';
const ABOUT_URL = 'https://jaysonmartinez.org/about-njgo-alliance';
const EIN = '42-4560093';

export default function NjgoDonateModal({ onClose }) {
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className="njgo-donate-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="njgo-donate-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="njgo-donate-title"
      >
        <h2 id="njgo-donate-title">Donate to the NJGO</h2>
        <a
          className="njgo-overview-link"
          href={DONATE_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span className="njgo-overview-link-label">
            Give via Zeffy
            <ExternalLinkIcon />
          </span>
        </a>
        <a
          className="njgo-overview-link"
          href={ABOUT_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <span className="njgo-overview-link-label">
            About the NJGO Alliance...
            <ExternalLinkIcon />
          </span>
        </a>
        <p className="njgo-donate-ein">EIN: {EIN}</p>
        <div className="njgo-upload-actions">
          <button type="button" className="njgo-upload-cancel" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
