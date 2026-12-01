import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Book, type Bookmark, type Highlight, type HighlightColor } from '../lib/api';
import { usePrefs } from '../lib/prefs';
import { useProgressSync } from '../lib/useProgressSync';
import { HIGHLIGHT_FILL, type ReaderHandle, type ReaderLocation, type SearchHit, type SelectionInfo, type TocItem } from '../readers/types';
import { SettingsPanel } from '../components/SettingsPanel';
import { SidePanel, type PanelTab, type SearchState } from '../components/SidePanel';
import { Popover } from '../components/Popover';
import { Icon } from '../components/Icon';
import { useReadingActivity } from '../lib/useReadingActivity';
import { formatMinutes, getSpeed, resetTracking, trackPosition } from '../lib/readingSpeed';

const SHORTCUTS: [string, string][] = [
  ['→ / Espaço', 'Próxima página'],
  ['← / Shift+Espaço', 'Página anterior'],
  ['T', 'Sumário'],
  ['/', 'Buscar no livro'],
  ['B', 'Marcar / desmarcar página'],
  ['N', 'Destaques e notas'],
  ['M', 'Marcadores'],
  ['A', 'Aparência'],
  ['F', 'Tela cheia'],
  ['H', 'Mostrar / esconder barras'],
  ['?', 'Esta ajuda'],
  ['Esc', 'Fechar painéis'],
];

const EpubReader = lazy(() => import('../readers/EpubReader').then((m) => ({ default: m.EpubReader })));
const PdfReader = lazy(() => import('../readers/PdfReader').then((m) => ({ default: m.PdfReader })));

const COLORS: HighlightColor[] = ['yellow', 'green', 'blue', 'pink'];
const COLOR_NAMES: Record<HighlightColor, string> = { yellow: 'Amarelo', green: 'Verde', blue: 'Azul', pink: 'Rosa' };

export function ReaderPage() {
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const { prefs } = usePrefs();
  const readerRef = useRef<ReaderHandle>(null);

  const book = useQuery({ queryKey: ['book', id], queryFn: () => api<Book>(`/books/${id}`) });
  const bookmarks = useQuery({ queryKey: ['bookmarks', id], queryFn: () => api<Bookmark[]>(`/books/${id}/bookmarks`) });
  const highlights = useQuery({ queryKey: ['highlights', id], queryFn: () => api<Highlight[]>(`/books/${id}/highlights`) });
  const sync = useProgressSync(id);
  const [params, setParams] = useSearchParams();
  const jumpTo = useRef(params.get('ir'));
  const poke = useReadingActivity(id);
  const [help, setHelp] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [search, setSearch] = useState<SearchState>({ query: '', hits: [], busy: false, done: false });
  const searchAbort = useRef<AbortController | null>(null);

  const [toc, setToc] = useState<TocItem[]>([]);
  const [loc, setLoc] = useState<ReaderLocation | null>(null);
  const [chrome, setChrome] = useState(true);
  const [panel, setPanel] = useState<PanelTab | 'settings' | null>(null);
  const [panelKey, setPanelKey] = useState(0);
  const openPanel = (p: PanelTab | 'settings') => {
    setPanel(p);
    setPanelKey((k) => k + 1);
  };
  const [selection, setSelection] = useState<SelectionInfo | null>(null);
  const [editing, setEditing] = useState<Highlight | null>(null);
  const [error, setError] = useState<string | null>(null);

  const invalidate = (key: string) => qc.invalidateQueries({ queryKey: [key, id] });

  const addBookmark = useMutation({
    mutationFn: (b: { location: string; label: string }) => api<Bookmark>(`/books/${id}/bookmarks`, { method: 'POST', json: b }),
    onSuccess: () => invalidate('bookmarks'),
  });
  const delBookmark = useMutation({
    mutationFn: (bmId: string) => api(`/books/${id}/bookmarks/${bmId}`, { method: 'DELETE' }),
    onSuccess: () => invalidate('bookmarks'),
  });
  const addHighlight = useMutation({
    mutationFn: (h: { location: string; text: string; color: HighlightColor }) =>
      api<Highlight>(`/books/${id}/highlights`, { method: 'POST', json: h }),
    onSuccess: (h) => {
      qc.setQueryData<Highlight[]>(['highlights', id], (old) => [...(old ?? []), h]);
    },
  });
  const patchHighlight = useMutation({
    mutationFn: (h: { id: string; color?: HighlightColor; note?: string | null }) =>
      api<Highlight>(`/books/${id}/highlights/${h.id}`, { method: 'PATCH', json: { color: h.color, note: h.note } }),
    onSuccess: (h) => qc.setQueryData<Highlight[]>(['highlights', id], (old) => old?.map((x) => (x.id === h.id ? h : x))),
  });
  // Último destaque criado ou apagado, para desfazer
  const [undo, setUndo] = useState<{ kind: 'created' | 'deleted'; h: Highlight } | null>(null);
  useEffect(() => {
    if (!undo) return;
    const t = window.setTimeout(() => setUndo(null), 6000);
    return () => window.clearTimeout(t);
  }, [undo]);
  const restoreHighlight = useMutation({
    mutationFn: (h: Highlight) =>
      api<Highlight>(`/books/${id}/highlights`, { method: 'POST', json: { location: h.location, text: h.text, color: h.color, note: h.note } }),
    onSuccess: (h) => qc.setQueryData<Highlight[]>(['highlights', id], (old) => [...(old ?? []), h]),
  });
  function removeHighlight(h: Highlight) {
    delHighlight.mutate(h.id);
    setUndo({ kind: 'deleted', h });
  }
  function undoLast() {
    if (!undo) return;
    if (undo.kind === 'created') delHighlight.mutate(undo.h.id);
    else restoreHighlight.mutate(undo.h);
    setUndo(null);
  }

  const delHighlight = useMutation({
    mutationFn: (hlId: string) => api(`/books/${id}/highlights/${hlId}`, { method: 'DELETE' }),
    onSuccess: (_r, hlId) => qc.setQueryData<Highlight[]>(['highlights', id], (old) => old?.filter((x) => x.id !== hlId)),
  });

  // Se o leitor remontar, reabre na última posição vista (e não na que veio do servidor ao abrir)
  const lastLocation = useRef<string | null>(null);
  const onLocation = useCallback(
    (l: ReaderLocation) => {
      lastLocation.current = l.location;
      setLoc(l);
      sync.report(l.location, l.percent, l.moved);
      if (l.remaining) trackPosition(l.remaining.unit, l.remaining.book);
      poke();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sync.report, poke],
  );

  useEffect(() => {
    resetTracking();
    return () => searchAbort.current?.abort();
  }, [id]);

  async function runSearch(query: string) {
    searchAbort.current?.abort();
    const q = query.trim();
    if (q.length < 2) {
      setSearch({ query: q, hits: [], busy: false, done: false });
      return;
    }
    const ctrl = new AbortController();
    searchAbort.current = ctrl;
    setSearch({ query: q, hits: [], busy: true, done: false });
    const hits = (await readerRef.current?.search(q, ctrl.signal)) ?? [];
    if (!ctrl.signal.aborted) setSearch({ query: q, hits, busy: false, done: true });
  }

  function goHit(hit: SearchHit) {
    readerRef.current?.goTo(hit.location, { flash: true });
    setPanel(null);
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.().catch(() => {});
  }

  useEffect(() => {
    const on = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);

  // O link "Abrir no livro" vale uma vez: ao recarregar, volta para a posição de leitura
  useEffect(() => {
    if (loc && params.has('ir')) setParams({}, { replace: true });
  }, [loc, params, setParams]);

  // Tocar no menu de marcação pode desfazer a seleção antes do clique: segura o menu um instante
  const holdSelection = useRef(0);
  const onSelection = useCallback((s: SelectionInfo | null) => {
    if (s?.text) {
      setSelection(s);
      return;
    }
    const left = holdSelection.current - Date.now();
    if (left <= 0) setSelection(null);
    else window.setTimeout(() => setSelection((cur) => (cur && Date.now() >= holdSelection.current ? null : cur)), left + 20);
  }, []);
  const onHighlightClick = useCallback((h: Highlight) => setEditing(h), []);
  const onTap = useCallback(() => setChrome((c) => !c), []);

  // Atalhos de teclado
  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => {});
  shortcutRef.current = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      setPanel(null);
      setEditing(null);
      setHelp(false);
      return;
    }
    const t = e.target as HTMLElement | null;
    if (t?.closest?.('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (editing) return;
    const k = e.key.toLowerCase();
    const actions: Record<string, () => void> = {
      t: () => (panel === 'toc' ? setPanel(null) : openPanel('toc')),
      '/': () => openPanel('search'),
      b: toggleBookmark,
      n: () => (panel === 'highlights' ? setPanel(null) : openPanel('highlights')),
      m: () => (panel === 'bookmarks' ? setPanel(null) : openPanel('bookmarks')),
      a: () => (panel === 'settings' ? setPanel(null) : openPanel('settings')),
      f: toggleFullscreen,
      h: () => setChrome((c) => !c),
      '?': () => setHelp((h) => !h),
    };
    const fn = actions[e.key === '?' ? '?' : k];
    if (fn) {
      e.preventDefault();
      fn();
    }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => shortcutRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (book.data) document.title = `${book.data.title} · fastbook`;
    return () => {
      document.title = 'fastbook';
    };
  }, [book.data]);

  const bms = bookmarks.data ?? [];
  const hls = highlights.data ?? [];
  const currentBookmarks = loc ? bms.filter((b) => loc.contains(b.location)) : [];
  const isPdf = book.data?.format === 'PDF';

  const percent = Math.round((loc?.percent ?? sync.initial?.percent ?? 0) * 100);
  const pageText = loc?.page
    ? `Página ${loc.page.current} de ${loc.page.total}`
    : loc?.chapterPage
      ? `Página ${loc.chapterPage.current} de ${loc.chapterPage.total} do capítulo`
      : '';

  function toggleBookmark() {
    if (!loc) return;
    if (currentBookmarks.length) currentBookmarks.forEach((b) => delBookmark.mutate(b.id));
    else {
      const pct = loc.page ? `Página ${loc.page.current}` : `${percent}%`;
      addBookmark.mutate({ location: loc.location, label: isPdf ? loc.label : [loc.label, pct].filter(Boolean).join(' · ') });
    }
  }

  function go(location: string) {
    readerRef.current?.goTo(location);
    setPanel(null);
  }

  function highlightSelection(color: HighlightColor, thenEdit = false) {
    if (!selection) return;
    const s = selection;
    addHighlight.mutate(
      { location: s.location, text: s.text.slice(0, 5000), color },
      {
        onSuccess: (h) => {
          if (thenEdit) setEditing(h);
          else setUndo({ kind: 'created', h });
        },
      },
    );
    s.clear();
    setSelection(null);
  }

  if (book.isError) {
    return (
      <div className="reader-error">
        <p>Livro não encontrado.</p>
        <Link to="/" className="btn">
          Voltar à biblioteca
        </Link>
      </div>
    );
  }

  const ReaderComp = isPdf ? PdfReader : EpubReader;
  const rem = loc?.remaining;
  const speed = rem ? getSpeed(rem.unit) : 0;
  const timeLeft = rem
    ? {
        chapter: rem.chapter !== undefined ? formatMinutes(rem.chapter / speed) : null,
        book: formatMinutes(rem.book / speed),
      }
    : null;

  return (
    <div className={`reader ${chrome ? 'chrome-on' : 'chrome-off'}`}>
      <header className="reader-bar reader-top">
        <Link to="/" className="icon-btn" aria-label="Voltar à biblioteca" title="Biblioteca">
          <Icon name="back" />
        </Link>
        <div className="reader-title">
          <strong>{book.data?.title ?? ''}</strong>
          {loc?.label && <span className="muted small">{loc.label}</span>}
        </div>
        <button className="icon-btn" onClick={() => openPanel('search')} aria-label="Buscar no livro" title="Buscar (/)">
          <Icon name="search" />
        </button>
        <button className="icon-btn" onClick={() => openPanel('toc')} aria-label="Sumário e anotações" title="Sumário (T)">
          <Icon name="toc" />
        </button>
        <button
          className={`icon-btn ${currentBookmarks.length ? 'active' : ''}`}
          onClick={toggleBookmark}
          aria-pressed={currentBookmarks.length > 0}
          aria-label={currentBookmarks.length ? 'Remover marcador' : 'Marcar esta página'}
          title="Marcador (B)"
        >
          <Icon name="bookmark" fill={currentBookmarks.length ? 'currentColor' : 'none'} />
        </button>
        <button className="icon-btn" onClick={() => openPanel('settings')} aria-label="Aparência" title="Aparência (A)">
          <Icon name="type" />
        </button>
        <button
          className="icon-btn desktop-only"
          onClick={toggleFullscreen}
          aria-label={fullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
          title="Tela cheia (F)"
        >
          <Icon name={fullscreen ? 'exitFullscreen' : 'fullscreen'} />
        </button>
        <button className="icon-btn desktop-only" onClick={() => setHelp(true)} aria-label="Atalhos de teclado" title="Atalhos (?)">
          <Icon name="keyboard" />
        </button>
      </header>

      <main className="reader-stage">
        {book.data && sync.initial !== undefined && (
          <Suspense fallback={<div className="reader-loading">Abrindo livro…</div>}>
          <ReaderComp
            ref={readerRef}
            bookId={id}
            initialLocation={lastLocation.current ?? jumpTo.current ?? sync.initial?.location ?? null}
            prefs={prefs}
            highlights={hls}
            chromeVisible={chrome}
            onReady={setToc}
            onError={setError}
            onLocation={onLocation}
            onSelection={onSelection}
            onHighlightClick={onHighlightClick}
            onTap={onTap}
          />
          </Suspense>
        )}
        {error && <div className="reader-loading error">{error}</div>}
        {sync.failed && !error && (
          <div className="reader-failed">
            <p>Não foi possível carregar sua posição de leitura. Verifique a internet.</p>
            <button className="btn btn-primary" onClick={() => window.location.reload()}>
              Tentar de novo
            </button>
          </div>
        )}
        <button className="edge-nav edge-prev" onClick={() => readerRef.current?.prev()} aria-label="Página anterior" tabIndex={-1}>
          <Icon name="chevronLeft" size={28} />
        </button>
        <button className="edge-nav edge-next" onClick={() => readerRef.current?.next()} aria-label="Próxima página" tabIndex={-1}>
          <Icon name="chevronRight" size={28} />
        </button>
      </main>

      {!chrome && pageText && (
        <div className="page-number" aria-hidden>
          {loc?.page ? `${loc.page.current} / ${loc.page.total}` : pageText}
        </div>
      )}

      <footer className="reader-bar reader-bottom">
        <button className="icon-btn nav-btn" onClick={() => readerRef.current?.prev()} aria-label="Página anterior">
          <Icon name="chevronLeft" size={24} />
        </button>
        <div className="reader-progress">
          <div className="bar">
            <span style={{ width: `${percent}%` }} />
          </div>
          <div className="reader-progress-info small">
            <span>
              {pageText && <strong>{pageText}</strong>}
              {pageText && ' · '}
              {percent}%
            </span>
            {timeLeft && (
              <span className="muted">
                {timeLeft.chapter && <span className="desktop-inline">{timeLeft.chapter} no capítulo · </span>}
                {timeLeft.book} no livro
              </span>
            )}
          </div>
        </div>
        <button className="icon-btn nav-btn" onClick={() => readerRef.current?.next()} aria-label="Próxima página">
          <Icon name="chevronRight" size={24} />
        </button>
      </footer>

      {sync.remote && (
        <div className="toast" role="status">
          <span>
            Você leu até {Math.round(sync.remote.percent * 100)}%
            {sync.remote.device ? ` no ${sync.remote.device}` : ' em outro aparelho'}.
          </span>
          <div className="toast-actions">
            <button
              className="btn btn-primary small"
              onClick={() => {
                readerRef.current?.goTo(sync.remote!.location);
                sync.dismissRemote();
              }}
            >
              Ir para lá
            </button>
            <button className="btn btn-ghost small" onClick={sync.dismissRemote}>
              Ficar aqui
            </button>
          </div>
        </div>
      )}

      {selection && !editing && (
        <Popover anchor={selection.rect} onPress={() => (holdSelection.current = Date.now() + 900)}>
          <div className="hl-picker">
            {COLORS.map((c) => (
              <button
                key={c}
                className="swatch"
                style={{ background: HIGHLIGHT_FILL[c] }}
                aria-label={`Destacar em ${COLOR_NAMES[c]}`}
                onClick={() => highlightSelection(c)}
              />
            ))}
            <span className="divider" />
            <button className="btn btn-ghost small" onClick={() => highlightSelection('yellow', true)}>
              Nota
            </button>
          </div>
        </Popover>
      )}

      {editing && (
        <HighlightSheet
          key={editing.id}
          highlight={editing}
          onClose={() => setEditing(null)}
          onColor={(color) => {
            patchHighlight.mutate({ id: editing.id, color });
            setEditing({ ...editing, color });
          }}
          onSaveNote={(note) => {
            patchHighlight.mutate({ id: editing.id, note: note || null });
            setEditing(null);
          }}
          onDelete={() => {
            removeHighlight(editing);
            setEditing(null);
          }}
        />
      )}

      {help && (
        <>
          <div className="scrim" onClick={() => setHelp(false)} />
          <div className="dialog dialog-sm" role="dialog" aria-label="Atalhos de teclado">
            <div className="sheet-head">
              <strong>Atalhos de teclado</strong>
              <button className="icon-btn" onClick={() => setHelp(false)} aria-label="Fechar">
                <Icon name="close" />
              </button>
            </div>
            <dl className="shortcuts">
              {SHORTCUTS.map(([k, label]) => (
                <div key={k}>
                  <dt>
                    {k.split(' / ').map((part, i) => (
                      <span key={part}>
                        {i > 0 && ' ou '}
                        <kbd>{part}</kbd>
                      </span>
                    ))}
                  </dt>
                  <dd>{label}</dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}

      {panel === 'settings' && (
        <>
          <div className="scrim scrim-light" onClick={() => setPanel(null)} />
          <div className="sheet sheet-bottom sheet-settings" role="dialog" aria-label="Aparência">
            <div className="sheet-head">
              <strong>Aparência</strong>
              <button className="icon-btn" onClick={() => setPanel(null)} aria-label="Fechar">
                <Icon name="close" />
              </button>
            </div>
            <SettingsPanel textControls={!isPdf} />
          </div>
        </>
      )}

      {panel && panel !== 'settings' && (
        <SidePanel
          key={panelKey}
          initialTab={panel}
          search={search}
          onSearch={runSearch}
          onGoHit={goHit}
          toc={toc}
          bookmarks={bms}
          highlights={hls}
          isPdf={isPdf}
          onGo={go}
          onDeleteBookmark={(bmId) => delBookmark.mutate(bmId)}
          onEditHighlight={(h) => {
            setPanel(null);
            setEditing(h);
          }}
          onDeleteHighlight={removeHighlight}
          onClose={() => setPanel(null)}
        />
      )}

      {undo && !sync.remote && (
        <div className="toast toast-undo" role="status">
          <span>{undo.kind === 'created' ? 'Trecho destacado.' : 'Destaque apagado.'}</span>
          <button className="btn btn-ghost small" onClick={undoLast}>
            Desfazer
          </button>
        </div>
      )}
    </div>
  );
}

function HighlightSheet(props: {
  highlight: Highlight;
  onClose: () => void;
  onColor: (c: HighlightColor) => void;
  onSaveNote: (note: string) => void;
  onDelete: () => void;
}) {
  const [note, setNote] = useState(props.highlight.note ?? '');
  return (
    <>
      <div className="scrim" onClick={props.onClose} />
      <div className="sheet sheet-bottom" role="dialog" aria-label="Destaque">
        <div className="sheet-head">
          <strong>Destaque</strong>
          <button className="icon-btn" onClick={props.onClose} aria-label="Fechar">
            <Icon name="close" />
          </button>
        </div>
        <blockquote className={`hl-quote hl-border-${props.highlight.color}`}>“{props.highlight.text}”</blockquote>
        <div className="hl-picker">
          {COLORS.map((c) => (
            <button
              key={c}
              className="swatch"
              aria-pressed={props.highlight.color === c}
              style={{ background: HIGHLIGHT_FILL[c] }}
              aria-label={COLOR_NAMES[c]}
              onClick={() => props.onColor(c)}
            />
          ))}
        </div>
        <label className="form">
          <span className="field-label">Nota</span>
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="Escreva algo sobre este trecho…" />
        </label>
        <div className="sheet-actions">
          <button className="btn btn-ghost danger" onClick={props.onDelete}>
            Apagar destaque
          </button>
          <button className="btn btn-primary" onClick={() => props.onSaveNote(note)}>
            Salvar
          </button>
        </div>
      </div>
    </>
  );
}
