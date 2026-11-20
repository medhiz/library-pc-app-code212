'use strict';
/**
 * Online exams.
 *
 * A super admin creates an exam: the exam link, the candidates' names, a start time and duration, the PCs to
 * reserve, and the lockdown level. One shared 6-digit code is generated. Candidates type that code at any
 * reserved PC during the exam window and the exam opens:
 *   - locked : only the exam page (a locked full-screen browser, no desktop, no other sites)
 *   - sites  : the exam page plus a few allowed websites
 *   - free   : the normal desktop, with the exam page opened for them
 *
 * A reserved PC is held for the exam from the moment it is created until the exam window ends, so normal
 * patrons are never sent to it. Every candidate's session ends when the exam window ends.
 */
const MIN = 60_000;
const LOCKDOWN = ['locked', 'sites', 'free'];
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const parse = (s, d) => { try { const v = JSON.parse(s); return v ?? d; } catch { return d; } };

const EMAIL_RE = /[^\s<>,;]+@[^\s<>,;]+\.[^\s<>,;]+/;
/** A candidate line/object -> { name, email }. Accepts "Name, email", "Name <email>", "email" or "Name". */
function parseCandidate(c) {
  if (c && typeof c === 'object') {
    const email = clean(c.email, 190).toLowerCase();
    const name = clean(c.name, 80);
    return { name: name || (email ? email.split('@')[0] : ''), email: EMAIL_RE.test(email) ? email : '' };
  }
  const line = clean(c, 280);
  const m = line.match(EMAIL_RE);
  const email = m ? m[0].toLowerCase() : '';
  let name = line.replace(EMAIL_RE, '').replace(/[<>(),;]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name) name = email ? email.split('@')[0] : '';
  return { name, email };
}

/** "https://exam.site/path" or "exam.site" -> "exam.site" (lower-case hostname), or null. */
function domainOf(s) {
  const raw = clean(s, 200).toLowerCase();
  if (!raw) return null;
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u.hostname) ? u.hostname : null;
  } catch { return null; }
}

module.exports = function installExams(Library, AppError) {
  Object.assign(Library.prototype, {
    examWindowEnd(e) { return Number(e.starts_at) + Number(e.duration_minutes) * MIN; },

    examStatus(e, t = this.now()) {
      if (e.cancelled) return 'cancelled';
      if (t >= this.examWindowEnd(e)) return 'done';
      if (t >= e.starts_at) return 'active';
      return 'scheduled';
    },

    examView(e, { withCode = false } = {}) {
      const t = this.now();
      return {
        id: e.id, title: e.title, url: e.url, lockdown: e.lockdown, allowed: parse(e.allowed, []),
        candidates: parse(e.candidates, []), startsAt: Number(e.starts_at), durationMinutes: e.duration_minutes,
        endsAt: this.examWindowEnd(e), pcIds: parse(e.pc_ids, []), status: this.examStatus(e, t),
        createdBy: e.created_by, createdAt: e.created_at, ...(withCode ? { code: e.code } : {}),
      };
    },

    /** Exams that still hold their PCs (not cancelled, window not over). */
    async liveExams(t = this.now()) {
      const rows = await this.db.all('SELECT * FROM exams WHERE cancelled = 0 AND (starts_at + duration_minutes * 60000) > ? ORDER BY starts_at', [t]);
      return rows;
    },

    /** PC ids currently reserved by a live exam -> excluded from normal assignment. */
    async heldExamPcIds(t = this.now()) {
      const out = new Set();
      for (const e of await this.liveExams(t)) for (const id of parse(e.pc_ids, [])) out.add(id);
      return out;
    },

    /** The live exam holding this PC (soonest to end), or null. */
    async examForPc(pcId, t = this.now()) {
      for (const e of await this.liveExams(t)) if (parse(e.pc_ids, []).includes(pcId)) return e;
      return null;
    },

    /** What the PC should show: before the window a countdown, during it the exam. */
    examPayload(e, phase, t = this.now()) {
      return {
        id: e.id, phase, title: e.title, startsAt: Number(e.starts_at), endsAt: this.examWindowEnd(e),
        mode: e.lockdown, url: e.url, allowed: parse(e.allowed, []),
      };
    },

    async allExams({ withCode = false } = {}) {
      const rows = await this.db.all('SELECT * FROM exams ORDER BY starts_at DESC LIMIT 200');
      return rows.map((e) => this.examView(e, { withCode }));
    },
    getExam(id) { return this.db.one('SELECT * FROM exams WHERE id = ?', [Number(id) || 0]); },

    async newExamCode() {
      const live = await this.liveExams();
      const taken = new Set(live.map((e) => e.code));
      for (let i = 0; i < 200; i++) {
        const c = String(Math.floor(100000 + Math.random() * 900000));
        if (!taken.has(c)) return c;
      }
      throw new AppError('conflict', 'Could not allocate an exam code. Try again.');
    },

    createExam(input, actor) {
      return this.locked(async () => {
        const t = this.now();
        const title = clean(input.title, 80);
        if (!title) throw new AppError('bad_request', 'Give the exam a title.');
        let url;
        try { const u = new URL(clean(input.url, 500)); if (!/^https?:$/.test(u.protocol)) throw 0; url = u.toString(); }
        catch { throw new AppError('bad_request', 'Enter a valid exam link starting with http:// or https://'); }
        const lockdown = LOCKDOWN.includes(input.lockdown) ? input.lockdown : 'locked';
        const allowed = lockdown === 'sites' ? [...new Set((Array.isArray(input.allowed) ? input.allowed : []).map(domainOf).filter(Boolean))].slice(0, 30) : [];
        const candidates = (Array.isArray(input.candidates) ? input.candidates : []).map(parseCandidate).filter((c) => c.name || c.email).slice(0, 500);
        const startsAt = Number(input.startsAt);
        if (!Number.isFinite(startsAt) || startsAt < t - 5 * MIN) throw new AppError('bad_request', 'The start time must be in the future.');
        const duration = Math.round(Number(input.durationMinutes));
        if (!(duration >= 1 && duration <= 600)) throw new AppError('bad_request', 'Duration must be between 1 and 600 minutes.');
        const pcIds = [...new Set((Array.isArray(input.pcIds) ? input.pcIds : []).map(String))];
        if (!pcIds.length) throw new AppError('bad_request', 'Choose at least one PC for the exam.');
        const endsAt = startsAt + duration * MIN;
        const live = await this.liveExams(t);
        for (const id of pcIds) {
          const pc = await this.getPc(id);
          if (!pc) throw new AppError('bad_request', `Unknown PC ${id}.`);
          for (const e of live) {
            if (!parse(e.pc_ids, []).includes(id)) continue;
            if (startsAt < this.examWindowEnd(e) && e.starts_at < endsAt) throw new AppError('conflict', `${pc.name} is already reserved for the exam "${e.title}" at that time.`);
          }
        }
        const code = await this.newExamCode();
        const { id } = await this.db.one(
          `INSERT INTO exams(title, url, lockdown, allowed, candidates, starts_at, duration_minutes, code, pc_ids, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
          [title, url, lockdown, JSON.stringify(allowed), JSON.stringify(candidates), startsAt, duration, code, JSON.stringify(pcIds), actor, t]);
        await this.audit(actor, 'exam.create', `${title}: ${pcIds.length} PC(s), ${duration}min, ${lockdown}`);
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
        // End any exam session running on those PCs now.
        for (const pid of parse(e.pc_ids, [])) {
          const s = await this.openSessionForPc(pid);
          if (s && s.exam_id === e.id) await this.endSession(s.id, 'admin', actor);
          this.fire('pc', pid);
        }
        await this.audit(actor, 'exam.cancel', e.title);
        this.fire('changed');
      });
    },

    /** Candidate typed the exam code at a reserved PC during the window -> start the exam session. */
    startExamSession(pcId, exam) {
      return this.locked(async () => {
        const t = this.now();
        if (await this.openSessionForPc(pcId)) throw new AppError('pc_busy', 'This computer is already in use.');
        const endsAt = this.examWindowEnd(exam);
        if (t >= endsAt) throw new AppError('exam_over', 'This exam has ended.');
        const { id } = await this.db.one('INSERT INTO sessions(pc_id, guest_label, exam_id, started_at, ends_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
          [pcId, `Exam: ${exam.title}`.slice(0, 60), exam.id, t, endsAt]);
        await this.audit(`${pcId} (pc)`, 'exam.start', `${exam.title} on ${pcId}`);
        this.fire('pc', pcId);
        this.fire('changed');
        return { sessionId: id, pcId };
      });
    },
  });
};
