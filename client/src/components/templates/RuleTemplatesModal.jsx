import { useEffect, useRef, useState } from "react";
import { Activity, Bell, Search, ShieldAlert, X } from "lucide-react";
import {
  createRuleTemplateGraph,
  RULE_TEMPLATES,
} from "../../utils/ruleTemplates.js";
import "./RuleTemplatesModal.css";

const categories = [
  "All templates",
  ...new Set(RULE_TEMPLATES.map(({ category }) => category)),
];

export default function RuleTemplatesModal({
  isOpen,
  onClose,
  onSelectTemplate,
}) {
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState(categories[0]);
  const dialogRef = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }

    const previouslyFocused = document.activeElement;
    const previousBodyOverflow = document.body.style.overflow;
    const handleKeyDown = (event) => {
      if (event.key === "Escape") {
        onClose();
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const focusableElements = dialogRef.current?.querySelectorAll(
        'button:not([disabled]), input:not([disabled])',
      );
      if (!focusableElements?.length) {
        return;
      }

      const firstElement = focusableElements[0];
      const lastElement = focusableElements[focusableElements.length - 1];
      if (event.shiftKey && document.activeElement === firstElement) {
        event.preventDefault();
        lastElement.focus();
      } else if (!event.shiftKey && document.activeElement === lastElement) {
        event.preventDefault();
        firstElement.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.body.style.overflow = "hidden";
    searchRef.current?.focus();

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousBodyOverflow;
      previouslyFocused?.focus?.();
    };
  }, [isOpen, onClose]);

  if (!isOpen) {
    return null;
  }

  const normalizedQuery = query.trim().toLowerCase();
  const filteredTemplates = RULE_TEMPLATES.filter((template) => {
    const matchesCategory =
      activeCategory === categories[0] || template.category === activeCategory;
    const searchableText =
      `${template.name} ${template.category} ${template.description} ${template.trigger}`.toLowerCase();
    return matchesCategory && searchableText.includes(normalizedQuery);
  });

  function handleSelect(template) {
    onSelectTemplate(createRuleTemplateGraph(template.id));
  }

  return (
    <div
      className="template-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <section
        ref={dialogRef}
        className="template-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="template-modal-title"
        aria-describedby="template-modal-description"
      >
        <header className="template-modal-header">
          <div className="template-modal-title-group">
            <span className="template-modal-icon" aria-hidden="true">
              <ShieldAlert size={18} />
            </span>
            <div>
              <p className="template-modal-eyebrow">RULE LIBRARY</p>
              <h2 id="template-modal-title">Start with a template</h2>
            </div>
          </div>
          <button
            className="template-modal-close"
            type="button"
            aria-label="Close rule templates"
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <p className="template-modal-description" id="template-modal-description">
          Choose a ready-made rule and customize its nodes on the canvas.
          Loading a template replaces the current canvas.
        </p>

        <label className="template-search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            placeholder="Search templates..."
            aria-label="Search rule templates"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>

        <div className="template-category-list" aria-label="Filter by category">
          {categories.map((category) => (
            <button
              className="template-category"
              type="button"
              key={category}
              aria-pressed={activeCategory === category}
              onClick={() => setActiveCategory(category)}
            >
              {category}
            </button>
          ))}
        </div>

        <div className="template-results" aria-live="polite">
          {filteredTemplates.length === 0 ? (
            <p className="template-empty">No templates match your search.</p>
          ) : (
            filteredTemplates.map((template) => (
              <article className="template-card" key={template.id}>
                <div className="template-card-icon" aria-hidden="true">
                  <Activity size={17} />
                </div>
                <div className="template-card-content">
                  <div className="template-card-meta">
                    <span>{template.category}</span>
                    <span className="template-trigger">
                      <Bell size={12} aria-hidden="true" />
                      {template.trigger}
                    </span>
                  </div>
                  <h3>{template.name}</h3>
                  <p>{template.description}</p>
                  <div className="template-card-footer">
                    <span>
                      3 nodes <span aria-hidden="true">·</span> 2 connections
                    </span>
                    <button
                      className="template-load-button"
                      type="button"
                      onClick={() => handleSelect(template)}
                    >
                      Load template
                    </button>
                  </div>
                </div>
              </article>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
