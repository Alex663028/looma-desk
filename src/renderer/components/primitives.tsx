import React from 'react';
import { t } from '../view-model/i18n.ts';

// One component per job. Variants are props, never new components.

export type Tone = 'neutral' | 'active' | 'attention' | 'danger' | 'muted';

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: React.ReactNode }): React.ReactElement {
  return <span className={`badge badge--${tone}`}>{children}</span>;
}

export function Button({
  variant = 'secondary',
  disabled,
  onClick,
  type = 'button',
  /** Shown as a tooltip; also the only way a disabled button can say why. */
  title,
  className,
  children,
}: {
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  onClick?: () => void;
  type?: 'button' | 'submit';
  title?: string;
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <button className={`btn btn--${variant}${className ? ` ${className}` : ''}`} disabled={disabled} onClick={onClick} type={type} title={title}>
      {children}
    </button>
  );
}

export function Card({
  title,
  meta,
  children,
  footer,
  className,
}: {
  title?: string;
  className?: string;
  meta?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
}): React.ReactElement {
  return (
    <section className={className ? `card ${className}` : 'card'}>
      {(title || meta) && (
        <header className="card__head">
          {title && <h2 className="card__title">{title}</h2>}
          {meta && <div className="card__meta">{meta}</div>}
        </header>
      )}
      <div className="card__body">{children}</div>
      {footer && <footer className="card__foot">{footer}</footer>}
    </section>
  );
}

export function EmptyState({ title, hint }: { title: string; hint: string }): React.ReactElement {
  return (
    <div className="empty">
      <p className="empty__title">{title}</p>
      <p className="empty__hint">{hint}</p>
    </div>
  );
}

export function ErrorBanner({ message, onDismiss }: { message: string; onDismiss?: () => void }): React.ReactElement {
  return (
    <div className="banner banner--danger" role="alert">
      <span>{message}</span>
      {onDismiss && <Button variant="ghost" onClick={onDismiss}>{t('common.dismiss')}</Button>}
    </div>
  );
}

export function Notice({ message }: { message: string }): React.ReactElement {
  return <div className="banner banner--info">{message}</div>;
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <label className="field">
      <span className="field__label">{label}</span>
      {children}
      {hint && <span className="field__hint">{hint}</span>}
    </label>
  );
}

export function Toolbar({ children }: { children: React.ReactNode }): React.ReactElement {
  return <div className="toolbar">{children}</div>;
}
