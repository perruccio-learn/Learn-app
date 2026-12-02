// Flashcard review session (spaced repetition with FSRS).

import { $, el, toast } from './util.js?v=d9f24884f04f';
import {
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
} from './cards.js?v=d9f24884f04f';

const RATINGS = [
  { rating: Rating.Again, label: 'Again', key: '1', cls: 'again' },
  { rating: Rating.Hard, label: 'Hard', key: '2', cls: 'hard' },
  { rating: Rating.Good, label: 'Good', key: '3', cls: 'good' },
  { rating: Rating.Easy, label: 'Easy', key: '4', cls: 'easy' },
];
// Review order: a continuous rotation, never a daily reset. The next card is always one of the
// least-seen active cards (fewest answers, from the synced `reps` count), picked at random among
// them; difficulty and due dates do not matter. The rotation lives in progress.json, so it goes on
// across openings, days and devices.

/** Times a card has been answered (0 = never seen). */
const seen = (s) => (isNew(s) ? 0 : s.reps || 0);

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

  /** Active (not trashed) cards with how many times each was seen. */
  _active() {
    const docs = {};
    const out = [];
    for (const card of this.decks?.cards || []) {
      const doc = (docs[card.dir] ??= this.sync.load(card.dir).doc);
      if (!isTrashed(doc, card.id)) out.push({ card, n: seen(doc.cards[card.id]) });
    }
    return out;
  }

  /** Show a random card among the least-seen ones (never the one just answered, if there is another). */
  _next() {
    const active = this._active();
    const pool = active.length > 1 ? active.filter((a) => a.card.id !== this.lastId) : active;
    const min = Math.min(...pool.map((a) => a.n));
    const least = pool.filter((a) => a.n === min);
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

  rate(rating) {
    if (!this.current || !this.revealed) return;
    const card = this.current;
    const now = new Date();
    const doc = this.sync.load(card.dir).doc;
    const before = doc.cards[card.id] || null;
    const wasNew = isNew(before);
    const result = scheduler.next(toFsrsCard(before, now), now, rating);
    const after = fromFsrsCard(card.id, result.card);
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
    for (const r of RATINGS) {
      bar.append(
        el(
          'button',
          { type: 'button', class: `rate rate-${r.cls}`, dataset: { rating: r.rating }, onclick: () => this.rate(r.rating) },
          el('span', { class: 'rate-label' }, r.label),
        ),
      );
    }
    document.addEventListener('keydown', (e) => {
      if (this.root.hidden || this.trash.dialog.open || e.target.closest?.('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === ' ' || e.key === 'Enter') && !this.revealed) {
        e.preventDefault();
        this.reveal();
      } else if (this.revealed && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        this.rate(Number(e.key));
      } else if (e.key === ' ' && this.revealed) {
        e.preventDefault();
        this.rate(Rating.Good);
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
    // Round k = every active card seen k times; "left" counts those not yet seen a k-th time.
    const active = this._active();
    const min = Math.min(...active.map((a) => a.n));
    const left = active.filter((a) => a.n === min).length;
    $('#review-count').textContent = card ? `Round ${min + 1} · ${left} left` : '';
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
    $('#review-meta').textContent = [card.deck, card.stem, n ? `seen ${n}×` : 'new'].filter(Boolean).join(' · ');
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
