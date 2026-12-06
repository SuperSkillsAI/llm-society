// Camera recordings: a snapshot of what an agent could see at one moment, frozen so nobody can
// edit it after the fact. Agents keep their newest recordings; a recording stays retrievable by id
// after it falls out of the agent's own list, so one already shown to someone still works.
import { RECORDINGS_PER_AGENT } from '../config.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

const numericPart = (id) => Number(String(id).replace(/^rec-/, '')) || 0;

export function createRecordings({ now = Date.now } = {}) {
  let nextId = 1;
  const byId = new Map();      // every recording ever made in this session (for shown ones too)
  const byAgent = new Map();   // name -> newest RECORDINGS_PER_AGENT recordings, oldest first
  const inbox = new Map();     // name -> [{ from, recording_id, shownAt }]

  function record(name, snapshot) {
    const place = snapshot?.place;
    if (!place || typeof place !== 'object' || !isNum(place.x) || !isNum(place.z)) {
      throw new Error('recording needs a place with x and z');
    }
    const list = (v) => {
      if (v === undefined) return [];
      if (!Array.isArray(v)) throw new Error('recording needs present, heard and events to be lists');
      return v;
    };
    const rec = deepFreeze({
      id: 'rec-' + nextId++,
      by: name,
      t: now(),
      place: structuredClone(place),
      present: structuredClone(list(snapshot.present)),
      events: structuredClone(list(snapshot.events)),
      heard: structuredClone(list(snapshot.heard)),
    });
    byId.set(rec.id, rec);
    let mine = byAgent.get(name);
    if (!mine) { mine = []; byAgent.set(name, mine); }
    mine.push(rec);
    while (mine.length > RECORDINGS_PER_AGENT) mine.shift();
    return rec;
  }

  function show(by, recordingId, toName) {
    const rec = byId.get(recordingId);
    if (!rec) return { ok: false, error: 'there is no such recording' };
    if (rec.by !== by) return { ok: false, error: 'that is not your recording' };
    if (!toName || toName === by) return { ok: false, error: 'you need someone else to show it to' };
    let box = inbox.get(toName);
    if (!box) { box = []; inbox.set(toName, box); }
    box.push({ from: by, recording_id: recordingId, shownAt: now() });
    return { ok: true };
  }

  // Each shown recording is delivered once: the inbox is emptied by this call.
  function drainShown(name) {
    const box = inbox.get(name) || [];
    inbox.delete(name);
    return box.map((s) => {
      const rec = byId.get(s.recording_id);
      return {
        from: s.from,
        recording_id: s.recording_id,
        recorded_seconds_ago: rec ? Math.max(0, Math.round((now() - rec.t) / 1000)) : 0,
        recording: rec,
      };
    });
  }

  function get(id) {
    return byId.get(id);
  }

  function listFor(name, limit = 5) {
    const mine = byAgent.get(name) || [];
    return mine.slice(-limit).reverse().map((rec) => ({
      id: rec.id,
      minutes_ago: Math.max(0, Math.round((now() - rec.t) / 60000)),
      place: rec.place?.zone ?? null,
    }));
  }

  function toJSON() {
    const inboxOut = {};
    for (const [name, box] of inbox) inboxOut[name] = box.map((s) => ({ ...s }));
    return { nextId, recordings: [...byId.values()], inbox: inboxOut };
  }

  // Tolerant: skips records that are missing an id, owner, time or place.
  function load(json) {
    if (!json || typeof json !== 'object') return;
    if (Array.isArray(json.recordings)) {
      byId.clear();
      byAgent.clear();
      for (const r of json.recordings) {
        if (!r || typeof r !== 'object') continue;
        if (typeof r.id !== 'string' || typeof r.by !== 'string' || !isNum(r.t)) continue;
        if (!r.place || typeof r.place !== 'object') continue;
        byId.set(r.id, deepFreeze(structuredClone(r)));
      }
      const sorted = [...byId.values()].sort((a, b) => a.t - b.t || numericPart(a.id) - numericPart(b.id));
      for (const rec of sorted) {
        let mine = byAgent.get(rec.by);
        if (!mine) { mine = []; byAgent.set(rec.by, mine); }
        mine.push(rec);
        while (mine.length > RECORDINGS_PER_AGENT) mine.shift();
      }
      const highest = Math.max(0, ...[...byId.keys()].map(numericPart));
      nextId = Math.max(highest + 1, Number.isInteger(json.nextId) && json.nextId > 0 ? json.nextId : 1);
    } else if (Number.isInteger(json.nextId) && json.nextId > 0) {
      nextId = json.nextId;
    }
    if (json.inbox && typeof json.inbox === 'object') {
      inbox.clear();
      for (const [name, box] of Object.entries(json.inbox)) {
        if (!Array.isArray(box)) continue;
        const valid = box.filter((s) => s && typeof s.from === 'string' && typeof s.recording_id === 'string' && isNum(s.shownAt));
        if (valid.length) inbox.set(name, valid.map((s) => ({ from: s.from, recording_id: s.recording_id, shownAt: s.shownAt })));
      }
    }
  }

  return { record, show, drainShown, get, listFor, toJSON, load };
}
