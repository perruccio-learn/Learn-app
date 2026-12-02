// Flashcard review session (spaced repetition with FSRS).

import { $, el, toast } from './util.js?v=bcb5b8d55a8d';
import {
  RECENT_K,
  Rating,
  dayKey,
  deviceId,
  fromFsrsCard,
  isNew,
  isTrashed,
  loadMath,
  renderRich,
  scheduler,
  toFsrsCard,
} from './cards.js?v=bcb5b8d55a8d';

// Two answers. FSRS state is still updated (Wrong = Again, Right = Good) but does not set the order.
const ANSWERS = [
  { ok: false, label: 'Wrong', key: '1', cls: 'again' },
  { ok: true, label: 'Right', key: '2', cls: 'good' },
];

// Review order: a continuous rotation, never a daily reset. Each card has a priority
//   p = (times seen) - (wrong answers among its last K answers),
// and the next card is a random one among those with the lowest p (never the card just answered,
// if there is another). A card seen fewer than K times counts its missing answers as wrong,
// so a never-seen card has p = -K and comes first. Difficulty is worth at most K views:
// a hard card seen many times still yields to one seen a few times. Answers given before `recent`
// was recorded count as right. Everything lives in progress.json (`reps`, `recent`), so the
// rotation goes on across openings, days and devices.
const K = RECENT_K; // tunable parameter, set in cards.js

/** Times a card has been answered (0 = never seen). */
const seen = (s) => (isNew(s) ? 0 : s.reps || 0);
/** Recorded answers, most recent last ('R'/'W', at most K). */
const recent = (s) => (isNew(s) ? '' : (s.recent || '').slice(-K));
/** Wrong answers in the last K, counting the answers a young card never had as wrong. */
const wrongs = (s) => [...recent(s)].filter((c) => c === 'W').length + Math.max(0, K - seen(s));
const priority = (s) => seen(s) - wrongs(s);

/** Counts for the library summary: {active, fresh, total, trashed, byDeck: {deck: {active, fresh}}}. */
export function summarize(decks, sync) {
  const out = { active: 0, fresh: 0, total: decks.cards.length, trashed: 0, byDeck: {} };
  for (const card of decks.cards) {
    const doc = sync.load(card.dir).doc;
    if (isTrashed(doc, card.id)) {
      out.trashed++;
      continue;
    }
    const deck = (out.byDeck[card.deck || card.stem] ??= { active: 0, fresh: 0 });
    out.active++;
    deck.active++;
    if (seen(doc.cards[card.id]) === 0) {
      out.fresh++;
      deck.fresh++;
    }
  }
  return out;
}

export class ReviewSession {
  constructor({ sync, onExit }) {
    this.sync = sync;
    this.onExit = onExit;
    this.root = $('#view-review');
    this.current = null;
    this.revealed = false;
    this.history = [];
    this.lastId = null;
    this.decks = null;
    this.trash = new TrashDialog({ sync, onChange: () => this._render() });
    this._bind();
  }

  attach(sync) {
    this.sync = sync;
    this.trash.sync = sync;
  }

  // ------------------------------------------------------------------ rotation

  start(decks) {
    this.decks = decks;
    this.history = [];
    this.lastId = null;
    this._next();
  }

  /** Active (not trashed) cards with their priority (lower comes first). */
  _active() {
    const docs = {};
    const out = [];
    for (const card of this.decks?.cards || []) {
      const doc = (docs[card.dir] ??= this.sync.load(card.dir).doc);
      if (!isTrashed(doc, card.id)) out.push({ card, p: priority(doc.cards[card.id]), fresh: seen(doc.cards[card.id]) === 0 });
    }
    return out;
  }

  /** Show a random card among the lowest-priority ones (never the one just answered, if there is another). */
  _next() {
    const active = this._active();
    const pool = active.length > 1 ? active.filter((a) => a.card.id !== this.lastId) : active;
    const min = Math.min(...pool.map((a) => a.p));
    const least = pool.filter((a) => a.p === min);
    this.current = least.length ? least[Math.floor(Math.random() * least.length)].card : null;
    this.revealed = false;
    this._render();
  }

  /** Move the current card to the trash (it keeps its review state; undo from the toast). */
  trashCurrent() {
    const card = this.current;
    if (!card) return;
    setTrashed(this.sync, card, true);
    toast('Card moved to the trash', {
      action: {
        label: 'Undo',
        fn: () => {
          setTrashed(this.sync, card, false);
          this.current = card;
          this.revealed = false;
          this._render();
        },
      },
    });
    this._next();
  }

  /** Record a Right (`ok`) or Wrong answer. */
  rate(ok) {
    if (!this.current || !this.revealed) return;
    const card = this.current;
    const now = new Date();
    const doc = this.sync.load(card.dir).doc;
    const before = doc.cards[card.id] || null;
    const wasNew = isNew(before);
    const result = scheduler.next(toFsrsCard(before, now), now, ok ? Rating.Good : Rating.Again);
    const after = { ...fromFsrsCard(card.id, result.card), recent: `${recent(before)}${ok ? 'R' : 'W'}`.slice(-K) };
    const day = dayKey(now.getTime());
    const device = deviceId();
    this.history.push({ card, before, wasNew, day, device, lastId: this.lastId });
    if (this.history.length > 30) this.history.shift();
    this.sync.mutate(
      card.dir,
      (d) => {
        d.cards[card.id] = after;
        d.days[day] ??= {};
        const c = (d.days[day][device] ??= { reviews: 0, new: 0 });
        c.reviews++;
        if (wasNew) c.new++;
      },
      { silent: true },
    );
    this.lastId = card.id;
    this._next();
  }

  undo() {
    const last = this.history.pop();
    if (!last) return;
    const { card, before, wasNew, day, device } = last;
    this.sync.mutate(
      card.dir,
      (d) => {
        // Restore the previous state with a fresh timestamp so the undo wins the merge.
        d.cards[card.id] = before
          ? { ...before, updatedAt: Date.now() }
          : { ...fromFsrsCard(card.id, toFsrsCard(null)), updatedAt: Date.now() };
        const c = d.days[day]?.[device];
        if (c) {
          c.reviews = Math.max(0, c.reviews - 1);
          if (wasNew) c.new = Math.max(0, c.new - 1);
        }
      },
      { silent: true },
    );
    this.lastId = last.lastId;
    this.current = card;
    this.revealed = false;
    this._render();
  }

  reveal() {
    if (!this.current || this.revealed) return;
    this.revealed = true;
    this._render();
  }

  // ------------------------------------------------------------------ UI

  _bind() {
    $('#review-card').addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      this.reveal();
    });
    $('#review-show').addEventListener('click', () => this.reveal());
    $('#review-undo').addEventListener('click', () => this.undo());
    $('#review-back').addEventListener('click', () => this.onExit());
    $('#review-finish').addEventListener('click', () => this.onExit());
    $('#review-trash').addEventListener('click', () => this.trashCurrent());
    $('#review-open-trash').addEventListener('click', () => this.decks && this.trash.open(this.decks));
    const bar = $('#review-ratings');
    for (const a of ANSWERS) {
      bar.append(
        el(
          'button',
          { type: 'button', class: `rate rate-${a.cls}`, title: `${a.label} (${a.key})`, dataset: { ok: String(a.ok) }, onclick: () => this.rate(a.ok) },
          el('span', { class: 'rate-label' }, a.label),
        ),
      );
    }
    document.addEventListener('keydown', (e) => {
      if (this.root.hidden || this.trash.dialog.open || e.target.closest?.('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === ' ' || e.key === 'Enter') && !this.revealed) {
        e.preventDefault();
        this.reveal();
      } else if (this.revealed && ['1', '2'].includes(e.key)) {
        e.preventDefault();
        this.rate(e.key === '2');
      } else if (e.key === ' ' && this.revealed) {
        e.preventDefault();
        this.rate(true);
      } else if (e.key === 'Delete') {
        e.preventDefault();
        this.trashCurrent();
      } else if (e.key === 'z' || e.key === 'u') {
        this.undo();
      } else if (e.key === 'Escape') {
        this.onExit();
      }
    });
  }

  _render() {
    const card = this.current;
    $('#review-undo').disabled = this.history.length === 0;
    const active = this._active();
    const fresh = active.filter((a) => a.fresh).length;
    $('#review-count').textContent = card ? `${active.length} cards · ${fresh} never seen` : '';
    $('#review-done').hidden = !!card;
    $('#review-stage').hidden = !card;
    $('#review-trash').disabled = !card;
    const trashed = this.decks ? summarize(this.decks, this.sync).trashed : 0;
    $('#review-open-trash').hidden = trashed === 0;
    $('#review-open-trash').textContent = `Trash (${trashed})`;
    if (!card) {
      $('#review-done-text').textContent = 'No active cards: a session’s cards unlock when you mark it as done.';
      return;
    }
    const doc = this.sync.load(card.dir).doc;
    const s = doc.cards[card.id];
    const n = seen(s);
    const r = recent(s);
    const w = [...r].filter((c) => c === 'W').length;
    $('#review-meta').textContent = [card.deck, card.stem, n ? `seen ${n}×` : 'new', w ? `wrong ${w} of last ${r.length}` : null].filter(Boolean).join(' · ');
    renderRich($('#review-front'), card.front);
    const back = $('#review-back-text');
    back.hidden = !this.revealed;
    $('#review-divider').hidden = !this.revealed;
    if (this.revealed) renderRich(back, card.back);
    $('#review-show').hidden = this.revealed;
    $('#review-ratings').hidden = !this.revealed;
  }
}

/** Put a card in the trash or take it out (synced at once, like an answer). */
export function setTrashed(sync, card, trashed) {
  sync.mutate(card.dir, (d) => (d.trash[card.id] = { id: card.id, trashed, updatedAt: Date.now() }), { silent: true });
}

/** The trash: cards kept with their review state but never reviewed, each one restorable. */
export class TrashDialog {
  constructor({ sync, onChange = () => {} }) {
    this.sync = sync;
    this.onChange = onChange;
    this.decks = null;
    this.dialog = $('#trash-dialog');
    $('#trash-close').addEventListener('click', () => this.dialog.close());
    $('#trash-restore-all').addEventListener('click', () => {
      for (const card of this._cards()) setTrashed(this.sync, card, false);
      this._draw();
    });
    this.dialog.addEventListener('close', () => this.onChange());
  }

  _cards() {
    return (this.decks?.cards || []).filter((c) => isTrashed(this.sync.load(c.dir).doc, c.id));
  }

  async open(decks) {
    this.decks = decks;
    await loadMath();
    this._draw();
    if (!this.dialog.open) this.dialog.showModal();
  }

  _draw() {
    const cards = this._cards();
    $('#trash-empty').hidden = cards.length > 0;
    $('#trash-restore-all').hidden = cards.length < 2;
    $('#trash-list').replaceChildren(
      ...cards.map((card) => {
        const front = el('div', { class: 'trash-front' });
        renderRich(front, card.front);
        return el(
          'li',
          { class: 'trash-item' },
          el('div', { class: 'trash-body' }, el('p', { class: 'review-meta' }, [card.deck, card.stem].filter(Boolean).join(' · ')), front),
          el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { setTrashed(this.sync, card, false); this._draw(); } }, 'Restore'),
        );
      }),
    );
  }
}

export function warnIfLocked(decks) {
  if (!decks.cards.length && decks.locked) toast('Cards unlock when you mark their session as done.');
}
