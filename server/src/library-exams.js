'use strict';
/**
 * Online exams.
 *
 * A super admin creates an exam: the exam link, the candidates, a PC set, the lockdown, an open **window**
 * (from a start time to an end time – it may last all day or several days) and a **per-candidate duration**
 * (e.g. 60 minutes). Each candidate's own session lasts that duration from when they start, but never past the
 * window end.
 *
 * Two ways in:
 *   - one shared code: everyone uses the same 6-digit code and the same exam link;
 *   - a code per candidate: each candidate gets their own code, and may have their own link.
 *
 * Lockdown: locked (only the exam page), sites (exam page + a few allowed sites), free (desktop + exam opened).
 * A reserved PC is held from the moment the exam is created until the window ends; normal patrons never get it.
 */
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const LOCKDOWN = ['locked', 'sites', 'free'];
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const parse = (s, d) => { try { const v = JSON.parse(s); return v ?? d; } catch { return d; } };
const EMAIL_RE = /[^\s<>,;]+@[^\s<>,;]+\.[^\s<>,;]+/;
const URL_RE = /https?:\/\/[^\s<>,;]+/i;

function validUrl(s, max = 500) {
  try { const u = new URL(clean(s, max)); return /^https?:$/.test(u.protocol) ? u.toString() : null; } catch { return null; }
}

/** A candidate line/object -> { name, email, url }. Accepts "Name, email, https://link" in any order. */
function parseCandidate(c) {
  if (c && typeof c === 'object') {
    const email = clean(c.email, 190).toLowerCase();
    const name = clean(c.name, 80);
    const url = c.url ? validUrl(c.url) : null;
    return { name: name || (email ? email.split('@')[0] : ''), email: EMAIL_RE.test(email) ? email : '', ...(url ? { url } : {}) };
  }
  let line = clean(c, 500);
  const um = line.match(URL_RE); const url = um ? validUrl(um[0]) : null;
  if (um) line = line.replace(um[0], ' ');
  const em = line.match(EMAIL_RE); const email = em ? em[0].toLowerCase() : '';
  let name = line.replace(EMAIL_RE, '').replace(/[<>(),;]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) name = email ? email.split('@')[0] : '';
  return { name, email, ...(url ? { url } : {}) };
}

function domainOf(s) {
  const raw = clean(s, 200).toLowerCase();
  if (!raw) return null;
  try { const u = new URL(raw.includes('://') ? raw : `https://${raw}`); return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) ? u.hostname : null; } catch { return null; }
}

module.exports = function installExams(Library, AppError) {
  Object.assign(Library.prototype, {
    examWindowEnd(e) { return Number(e.window_ends_at); },

    examStatus(e, t = this.now()) {
      if (e.cancelled) return 'cancelled';
      if (t >= this.examWindowEnd(e)) return 'done';
      if (t >= e.starts_at) return 'active';
      return 'scheduled';
    },

    examView(e, { withCode = false } = {}) {
      const t = this.now();
      const perCandidate = !!e.per_candidate;
      const candidates = parse(e.candidates, []).map((c) => ({
        name: c.name, email: c.email || '', ...(c.url ? { url: c.url } : {}), used: !!c.usedAt,
        ...(withCode && perCandidate ? { code: c.code } : {}),
      }));
      return {
        id: e.id, title: e.title, url: e.url, lockdown: e.lockdown, allowed: parse(e.allowed, []),
        perCandidate, candidates, startsAt: Number(e.starts_at), windowEndsAt: this.examWindowEnd(e), endsAt: this.examWindowEnd(e),
        durationMinutes: e.duration_minutes, pcIds: parse(e.pc_ids, []), status: this.examStatus(e, t),
        createdBy: e.created_by, createdAt: e.created_at, ...(withCode && !perCandidate ? { code: e.code } : {}),
      };
    },

    /** Exams that still hold their PCs (not cancelled, window not over). */
    liveExams(t = this.now()) {
      return this.db.all('SELECT * FROM exams WHERE cancelled = 0 AND window_ends_at > ? ORDER BY starts_at', [t]);
    },

    async heldExamPcIds(t = this.now()) {
      const out = new Set();
      for (const e of await this.liveExams(t)) for (const id of parse(e.pc_ids, [])) out.add(id);
      return out;
    },

    async examForPc(pcId, t = this.now()) {
      for (const e of await this.liveExams(t)) if (parse(e.pc_ids, []).includes(pcId)) return e;
      return null;
    },

    /** Payload for the PC. For an open exam the url/end come from that candidate's session. */
    examPayload(e, phase, { session = null } = {}) {
      return {
        id: e.id, phase, title: e.title, startsAt: Number(e.starts_at),
        endsAt: session ? Number(session.ends_at) : this.examWindowEnd(e),
        mode: e.lockdown, url: (session && session.exam_url) || e.url, allowed: parse(e.allowed, []),
      };
    },

    async allExams({ withCode = false } = {}) {
      const rows = await this.db.all('SELECT * FROM exams ORDER BY starts_at DESC LIMIT 200');
      return rows.map((e) => this.examView(e, { withCode }));
    },
    getExam(id) { return this.db.one('SELECT * FROM exams WHERE id = ?', [Number(id) || 0]); },

    async takenExamCodes() {
      const set = new Set();
      for (const e of await this.liveExams()) { if (e.code) set.add(e.code); for (const c of parse(e.candidates, [])) if (c.code) set.add(c.code); }
      return set;
    },
    makeExamCode(taken) {
      for (let i = 0; i < 400; i++) { const c = String(Math.floor(100000 + Math.random() * 900000)); if (!taken.has(c)) { taken.add(c); return c; } }
      throw new AppError('conflict', 'Could not allocate an exam code. Try again.');
    },

    /** Does this code start a sitting here? -> { ok, candidate } or a reason. */
    examCodeMatch(exam, code) {
      if (!/^\d{6}$/.test(String(code || ''))) return { ok: false };
      if (exam.per_candidate) {
        const cands = parse(exam.candidates, []);
        const c = cands.find((x) => x.code === code);
        if (!c) return { ok: false };
        if (c.usedAt) return { ok: false, used: true };
        return { ok: true, candidate: c };
      }
      const eq = exam.code && code.length === exam.code.length && require('crypto').timingSafeEqual(Buffer.from(code), Buffer.from(exam.code));
      return { ok: !!eq, candidate: null };
    },

    createExam(input, actor) {
      return this.locked(async () => {
        const t = this.now();
        const title = clean(input.title, 80);
        if (!title) throw new AppError('bad_request', 'Give the exam a title.');
        const url = validUrl(input.url);
        if (!url) throw new AppError('bad_request', 'Enter a valid exam link starting with http:// or https://');
        const lockdown = LOCKDOWN.includes(input.lockdown) ? input.lockdown : 'locked';
        const allowed = lockdown === 'sites' ? [...new Set((Array.isArray(input.allowed) ? input.allowed : []).map(domainOf).filter(Boolean))].slice(0, 30) : [];
        const perCandidate = !!input.perCandidate;
        const candidates = (Array.isArray(input.candidates) ? input.candidates : []).map(parseCandidate).filter((c) => c.name || c.email).slice(0, 500);
        const startsAt = Number(input.startsAt);
        if (!Number.isFinite(startsAt) || startsAt < t - 5 * MIN) throw new AppError('bad_request', 'The start time must be in the future.');
        const duration = Math.round(Number(input.durationMinutes));
        if (!(duration >= 1 && duration <= 600)) throw new AppError('bad_request', 'Minutes per candidate must be between 1 and 600.');
        // Window end: given, or (single sitting) start + duration. May be days later.
        let windowEndsAt = input.windowEndsAt != null && input.windowEndsAt !== '' ? Number(input.windowEndsAt) : startsAt + duration * MIN;
        if (!Number.isFinite(windowEndsAt) || windowEndsAt <= startsAt) throw new AppError('bad_request', 'The exam must close after it opens.');
        if (windowEndsAt > startsAt + 30 * DAY) throw new AppError('bad_request', 'An exam can stay open for at most 30 days.');
        const pcIds = [...new Set((Array.isArray(input.pcIds) ? input.pcIds : []).map(String))];
        if (!pcIds.length) throw new AppError('bad_request', 'Choose at least one PC for the exam.');
        if (perCandidate && !candidates.length) throw new AppError('bad_request', 'Add at least one candidate (per-candidate codes are on).');
        const live = await this.liveExams(t);
        for (const id of pcIds) {
          const pc = await this.getPc(id);
          if (!pc) throw new AppError('bad_request', `Unknown PC ${id}.`);
          for (const e of live) {
            if (!parse(e.pc_ids, []).includes(id)) continue;
            if (startsAt < this.examWindowEnd(e) && e.starts_at < windowEndsAt) throw new AppError('conflict', `${pc.name} is already reserved for the exam "${e.title}" at that time.`);
          }
        }
        const taken = await this.takenExamCodes();
        let code = '';
        if (perCandidate) { for (const c of candidates) c.code = this.makeExamCode(taken); }
        else code = this.makeExamCode(taken);
        const { id } = await this.db.one(
          `INSERT INTO exams(title, url, lockdown, allowed, per_candidate, candidates, starts_at, window_ends_at, duration_minutes, code, pc_ids, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          [title, url, lockdown, JSON.stringify(allowed), perCandidate ? 1 : 0, JSON.stringify(candidates), startsAt, windowEndsAt, duration, code, JSON.stringify(pcIds), actor, t]);
        await this.audit(actor, 'exam.create', `${title}: ${pcIds.length} PC(s), ${duration}min each, ${lockdown}${perCandidate ? ', per-candidate codes' : ''}`);
        for (const pid of pcIds) this.fire('pc', pid);
        this.fire('changed');
        return this.examView(await this.getExam(id), { withCode: true });
      });
    },

    cancelExam(id, actor) {
      return this.locked(async () => {
        const e = await this.getExam(id);
        if (!e) throw new AppError('not_found', 'Unknown exam');
        if (e.cancelled) return;
        await this.db.run('UPDATE exams SET cancelled = 1 WHERE id = ?', [e.id]);
        for (const pid of parse(e.pc_ids, [])) {
          const s = await this.openSessionForPc(pid);
          if (s && s.exam_id === e.id) await this.endSession(s.id, 'admin', actor);
          this.fire('pc', pid);
        }
        await this.audit(actor, 'exam.cancel', e.title);
        this.fire('changed');
      });
    },

    /** Staff open the exam on a reserved PC themselves (no code; the default exam link). */
    staffOpenExam(pcId, actor) {
      return this.locked(async () => {
        const exam = await this.examForPc(pcId);
        if (!exam) throw new AppError('bad_request', 'No exam is reserved on this PC.');
        if (this.now() < exam.starts_at) throw new AppError('bad_request', `The exam has not opened yet (opens ${new Date(Number(exam.starts_at)).toLocaleString()}).`);
        await this.audit(actor, 'exam.staff_open', `${exam.title} on ${pcId}`);
        return this.startExamSession(pcId, exam, null, { staff: true });
      });
    },

    /** Candidate typed a valid code -> start their sitting (duration from now, capped at the window end). */
    startExamSession(pcId, examArg, candidate = null, { staff = false } = {}) {
      return this.locked(async () => {
        const t = this.now();
        const exam = await this.getExam(examArg.id); // fresh (candidate "used" flags)
        if (!exam || exam.cancelled) throw new AppError('exam_over', 'This exam is no longer available.');
        if (await this.openSessionForPc(pcId)) throw new AppError('pc_busy', 'This computer is already in use.');
        const windowEnd = this.examWindowEnd(exam);
        if (t >= windowEnd) throw new AppError('exam_over', 'This exam has ended.');
        let examUrl = exam.url; let who = staff ? 'opened by staff' : '';
        if (exam.per_candidate && !staff) {
          const cands = parse(exam.candidates, []);
          const c = candidate ? cands.find((x) => x.code === candidate.code) : null;
          if (!c) throw new AppError('bad_code', 'That exam code is not valid.');
          if (c.usedAt) throw new AppError('used_code', 'This code has already been used.');
          c.usedAt = t;
          examUrl = c.url || exam.url; who = c.name || c.email || '';
          await this.db.run('UPDATE exams SET candidates = ? WHERE id = ?', [JSON.stringify(cands), exam.id]);
        }
        const endsAt = Math.min(t + exam.duration_minutes * MIN, windowEnd);
        const label = `Exam: ${exam.title}${who ? ` — ${who}` : ''}`.slice(0, 80);
        const { id } = await this.db.one('INSERT INTO sessions(pc_id, guest_label, exam_id, exam_url, started_at, ends_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
          [pcId, label, exam.id, examUrl, t, endsAt]);
        await this.audit(`${pcId} (pc)`, 'exam.start', `${exam.title}${who ? ` — ${who}` : ''} on ${pcId} (${Math.round((endsAt - t) / MIN)}min)`);
        this.fire('pc', pcId);
        this.fire('changed');
        return { sessionId: id, pcId };
      });
    },
  });
};
