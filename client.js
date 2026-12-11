/**
 * Client half of the Session Purge bundle.
 *
 * Adds a trash-icon "Delete session" entry to the sidebar session context
 * menu. The entry opens a themed confirmation dialog; confirming posts the
 * session id to the host's `/api/session-purge` route (owner-peer only),
 * which runs the same purge operation the agent tool and the
 * `/purge-sessions` command use. The dialog doubles as the result surface,
 * so success, skips (for example a live session), and failures are all
 * visible where the user clicked.
 *
 * The module is self-contained: React comes from the browser module table
 * and every other service is reached through `ctx`, so nothing is imported
 * by package name.
 * @module @local/dsh-session-purge client
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-session-purge',
  factory(require) {
    const React = require('react')
    const { createElement: h, useEffect, useState } = React

    /** Locale namespace owned by this bundle. */
    const NS = 'sessionPurge'
    // Kept in sync with package.json by `npm run version:bump`.
    const VERSION = '1.1.0'

    /** Visible strings, English and Italian. */
    const DICTS = {
      en: {
        'menu.deleteSession': 'Delete session',
        'confirm.title': 'Delete session permanently?',
        'confirm.body': 'The stored log of "{title}" will be removed from disk. This cannot be undone.',
        'confirm.cancel': 'Cancel',
        'confirm.delete': 'Delete permanently',
        'confirm.deleting': 'Deleting…',
        'confirm.done': 'Session deleted.',
        'confirm.refreshFailed': 'Session deleted, but the sidebar could not be updated: {error}',
        'confirm.failed': 'Not deleted: {error}',
        'confirm.close': 'Close',
      },
      it: {
        'menu.deleteSession': 'Elimina sessione',
        'confirm.title': 'Eliminare la sessione definitivamente?',
        'confirm.body': 'Il log memorizzato di "{title}" verrà rimosso dal disco. L\'operazione non può essere annullata.',
        'confirm.cancel': 'Annulla',
        'confirm.delete': 'Elimina definitivamente',
        'confirm.deleting': 'Eliminazione…',
        'confirm.done': 'Sessione eliminata.',
        'confirm.refreshFailed': 'Sessione eliminata, ma non è stato possibile aggiornare la sidebar: {error}',
        'confirm.failed': 'Non eliminata: {error}',
        'confirm.close': 'Chiudi',
      },
    }

    /** Inline 15px trash glyph; the menu item supplies the danger color. */
    function TrashIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none' },
      },
      h('path', {
        d: 'M6.2 4.5V3.4a1 1 0 0 1 1-1h1.6a1 1 0 0 1 1 1v1.1M3.5 4.5h9M5.2 6.8l.55 6.4a1.6 1.6 0 0 0 1.6 1.45h1.3a1.6 1.6 0 0 0 1.6-1.45l.55-6.4',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M6.9 8v4.2M9.1 8v4.2',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round',
      }))
    }

    /** Dialog styling from the host theme tokens; literal rgba only for the backdrop shadow. */
    const styles = {
      backdrop: {
        position: 'fixed', inset: 0, zIndex: 80,
        background: 'rgba(0, 0, 0, 0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      },
      panel: {
        background: 'var(--dsw-alias-bg-overlay)',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 12, padding: '20px 22px',
        maxWidth: 440, width: 'calc(100% - 48px)',
        boxShadow: '0 12px 40px rgba(0, 0, 0, 0.35)',
        color: 'var(--dsw-alias-label-primary)',
      },
      title: { margin: 0, fontSize: 15, fontWeight: 600 },
      body: { margin: '10px 0 0', fontSize: 13, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
      actions: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 },
      ghost: {
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 8,
        padding: '6px 14px', fontSize: 13, cursor: 'pointer',
      },
      danger: {
        background: 'var(--dsw-alias-state-error-primary)', color: '#ffffff',
        border: '1px solid var(--dsw-alias-state-error-primary)', borderRadius: 8,
        padding: '6px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
      },
    }

    /**
     * Register the menu icon, the confirmation dialog, and the sidebar
     * session menu entry; all resources are effect-owned.
     * @param ctx - the client root context for this bundle.
     */
    function apply(ctx) {
      ctx.locale.register(NS, 'en', DICTS.en)
      ctx.locale.register(NS, 'it', DICTS.it)

      /** The dialog request: `{ sessionId, title }` or null, plus its subscribers. */
      let request = null
      const listeners = new Set()
      const setRequest = (next) => {
        request = next
        for (const listener of listeners) listener(request)
      }

      /**
       * The themed confirmation dialog; doubles as the purge result surface.
       * @param props - slot props; `t` translates this bundle's namespace.
       * @returns the dialog or null when no request is open.
       */
      function ConfirmDialog({ t }) {
        const [state, setState] = useState(request)
        const [phase, setPhase] = useState('confirm')
        const [failure, setFailure] = useState('')
        useEffect(() => {
          const notify = (next) => { setState(next); setPhase('confirm'); setFailure('') }
          listeners.add(notify)
          return () => { listeners.delete(notify) }
        }, [])
        useEffect(() => {
          if (state === null || phase === 'sending') return undefined
          const onKey = (event) => { if (event.key === 'Escape') setRequest(null) }
          window.addEventListener('keydown', onKey)
          return () => window.removeEventListener('keydown', onKey)
        }, [state, phase])
        if (state === null) return null

        const startDelete = async () => {
          setPhase('sending')
          try {
            const response = await fetch('/api/session-purge', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: state.sessionId }),
            })
            const body = await response.json().catch(() => undefined)
            if (response.ok && body?.ok === true) {
              // Declare sessions as a dependency and await the authoritative
              // list pull. Optional access used to hide a missing service;
              // fire-and-forget also left rejected refreshes unhandled.
              try {
                await ctx.sessions.refresh()
              } catch (error) {
                setFailure(String(error?.message ?? error))
                setPhase('refresh-failed')
                return
              }
              setPhase('done')
              return
            }
            setFailure(body?.error ?? body?.result?.detail ?? `HTTP ${String(response.status)}`)
            setPhase('failed')
          } catch (error) {
            setFailure(String(error?.message ?? error))
            setPhase('failed')
          }
        }

        return h('div', {
          style: styles.backdrop, role: 'presentation',
          onClick: phase === 'sending' ? undefined : () => setRequest(null),
        },
        h('div', {
          style: styles.panel, role: 'dialog', 'aria-modal': 'true', 'aria-label': t('confirm.title'),
          onClick: (event) => event.stopPropagation(),
        },
        h('div', { style: styles.title }, t('confirm.title')),
        h('div', { style: { ...styles.body, marginTop: 4, fontSize: 11 } }, `Session Purge v${VERSION}`),
        phase === 'confirm' && h('p', { style: styles.body }, t('confirm.body', { title: state.title || state.sessionId })),
        phase === 'sending' && h('p', { style: styles.body }, t('confirm.deleting')),
        phase === 'done' && h('p', { style: { ...styles.body, color: 'var(--dsw-alias-state-success-primary)' } }, t('confirm.done')),
        phase === 'failed' && h('p', { style: { ...styles.body, color: 'var(--dsw-alias-state-error-primary)' } }, t('confirm.failed', { error: failure })),
        phase === 'refresh-failed' && h('p', { style: styles.body }, t('confirm.refreshFailed', { error: failure })),
        h('div', { style: styles.actions },
        phase === 'confirm' && h('button', { type: 'button', style: styles.ghost, onClick: () => setRequest(null) }, t('confirm.cancel')),
        phase === 'confirm' && h('button', { type: 'button', style: styles.danger, onClick: () => { void startDelete() } }, t('confirm.delete')),
        (phase === 'done' || phase === 'failed' || phase === 'refresh-failed') && h('button', { type: 'button', style: styles.ghost, onClick: () => setRequest(null) }, t('confirm.close')),
        )))
      }

      ctx.effect(() => ctx.slots.inject('contextMenu.icon', function* () {
        yield ctx.slots.register({ name: 'contextMenu.icon', key: 'session-purge.delete' }, TrashIcon)
      }), 'session-purge: menu icon')

      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'session-purge.confirm', locale: NS,
      }, ConfirmDialog)), 'session-purge: confirm dialog')

      ctx.effect(() => ctx.contextMenus.register({
        id: 'session.purge', target: 'session', order: 700,
        observe: () => [ctx.locale],
        resolve: (target) => [{
          id: 'purge',
          label: ctx.locale.bind(NS)('menu.deleteSession'),
          icon: { key: 'session-purge.delete' },
          danger: true, separatorBefore: true, afterContent: true,
          run: () => setRequest({ sessionId: target.sessionId, title: target.displayTitle }),
        }],
      }), 'session-purge: session menu action')
    }

    return {
      inject: ['slots', 'contextMenus', 'locale', 'sessions'],
      apply,
    }
  },
})
