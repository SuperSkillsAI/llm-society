// Clip editor: a collapsible "Clip" panel that builds a replay movie out of shots. It edits the clip model
// in clips.js and never renders anything itself; Export hands the finished clip to onExport. Plain DOM,
// text is always set with textContent, never as raw markup. Every change re-derives the transcript filter and the validation.
import {
  newClip,
  newShot,
  validateClip,
  clipDurationMs,
  frameCount,
  transcriptFilter,
  createLocalClipStore,
} from './clips.js';

const FPS_OPTIONS = [24, 30, 60];
const RESOLUTIONS = [
  { label: '1080p 1920×1080', width: 1920, height: 1080 },
  { label: '1440p 2560×1440', width: 2560, height: 1440 },
  { label: '4K 3840×2160', width: 3840, height: 2160 },
];
const FOUR_K_WARNING = '4K may not fit in memory on an 8 GB Mac; 1080p is recommended';
const LENS_OPTIONS = [18, 24, 35, 50, 85, 135];
const APERTURE_OPTIONS = [1.4, 2.8, 5.6];
const LETTERBOX_OPTIONS = [
  { label: 'None', value: null },
  { label: '2.39', value: 2.39 },
  { label: '1.85', value: 1.85 },
  { label: '1.78', value: 1.78 },
];
const MOTION_BLUR_SAMPLES = [1, 4, 8, 16];
const SHUTTER = 0.5;

function makeEl(doc, tag, props = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'checked') node.checked = !!value;
    else if (key === 'selected') node.selected = !!value;
    else if (key === 'disabled') node.disabled = !!value;
    else if (key === 'value') node.value = String(value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

function option(doc, value, label, selected = false) {
  return makeEl(doc, 'option', { value: String(value), text: label, selected });
}

function formatClock(t) {
  if (typeof t !== 'number' || !Number.isFinite(t)) return '--:--:--';
  return new Date(t).toISOString().slice(11, 19);
}

function newClipId() {
  return `clip-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export function createClipEditor({
  root,
  controller,
  getSelectedAgent = () => null,
  store = createLocalClipStore(),
  onExport = () => {},
  getTranscriptLink = null,
}) {
  if (!root || !controller) throw new Error('createClipEditor needs a root element and a controller');
  const doc = root.ownerDocument || globalThis.document;

  let clip = newClip({ id: newClipId(), name: 'Clip 1', fps: 24, width: 1920, height: 1080 });
  let pendingIn = null;
  let pendingOut = null;
  let message = '';

  const panel = makeEl(doc, 'details', { className: 'rp-clip', open: '' });
  const summary = makeEl(doc, 'summary', { text: 'Clip' });
  panel.append(summary);
  const body = makeEl(doc, 'div', { className: 'rp-clip-body' });
  panel.append(body);
  root.append(panel);

  // Each render rebuilds the body from the clip. Fast enough for a few shots; keeps the DOM simple.
  function render() {
    clip.transcript = transcriptFilter(clip);
    while (body.firstChild) body.removeChild(body.firstChild);
    body.append(...buildControls());
  }

  function changed() {
    render();
  }

  function setMessage(text) {
    message = text;
  }

  function buildControls() {
    const nameInput = makeEl(doc, 'input', { type: 'text', value: clip.name ?? '', 'aria-label': 'Clip name', placeholder: 'Clip name' });
    nameInput.addEventListener('change', () => {
      clip.name = nameInput.value;
      changed();
    });

    const fpsSel = makeEl(doc, 'select', { 'aria-label': 'Frame rate' }, FPS_OPTIONS.map((f) => option(doc, f, `${f} fps`, f === clip.fps)));
    fpsSel.addEventListener('change', () => {
      clip.fps = Number(fpsSel.value);
      changed();
    });

    const resSel = makeEl(doc, 'select', { 'aria-label': 'Resolution' }, RESOLUTIONS.map((r) =>
      option(doc, `${r.width}x${r.height}`, r.label, r.width === clip.width && r.height === clip.height)));
    const warn = makeEl(doc, 'div', { className: 'rp-muted', role: 'note', text: FOUR_K_WARNING, hidden: '' });
    if (clip.width >= 3840) warn.removeAttribute('hidden');
    resSel.addEventListener('change', () => {
      const [w, h] = resSel.value.split('x').map(Number);
      clip.width = w;
      clip.height = h;
      changed();
    });

    const inText = pendingIn === null ? '—' : formatClock(pendingIn);
    const outText = pendingOut === null ? '—' : formatClock(pendingOut);
    const markIn = makeEl(doc, 'button', { type: 'button', text: 'Mark in', onclick: () => {
      pendingIn = controller.snapshot().t;
      pendingOut = null;
      setMessage('');
      changed();
    } });
    const markOut = makeEl(doc, 'button', { type: 'button', text: 'Mark out', onclick: () => {
      const t = controller.snapshot().t;
      if (pendingIn === null) setMessage('Mark in first');
      else if (t <= pendingIn) setMessage('The out point must be after the in point');
      else {
        pendingOut = t;
        setMessage('');
      }
      changed();
    } });
    const addShot = makeEl(doc, 'button', { type: 'button', text: 'Add shot', onclick: () => {
      if (pendingIn === null || pendingOut === null) {
        setMessage('Mark in and out before adding a shot');
      } else if (pendingOut <= pendingIn) {
        setMessage('The out point must be after the in point');
      } else {
        const snap = controller.snapshot();
        const rig = JSON.parse(JSON.stringify(controller.rig));
        const shot = newShot({ startT: pendingIn, endT: pendingOut, rig, speed: snap.speed });
        const focus = getSelectedAgent() || null;
        if (focus) shot.lens.dof.focusAgent = focus;
        clip.shots.push(shot);
        pendingIn = null;
        pendingOut = null;
        setMessage('');
      }
      changed();
    } });

    const mbSel = makeEl(doc, 'select', { 'aria-label': 'Motion blur samples' }, MOTION_BLUR_SAMPLES.map((n) =>
      option(doc, n, `${n} blur sample${n === 1 ? '' : 's'}`, n === clip.motionBlur.samples)));
    mbSel.addEventListener('change', () => {
      clip.motionBlur = { samples: Number(mbSel.value), shutter: SHUTTER };
      changed();
    });

    const shotList = makeEl(doc, 'ol', { className: 'rp-shots' }, clip.shots.map((shot, i) => shotRow(shot, i)));
    const durationMs = clipDurationMs(clip);
    const frames = frameCount(clip);
    const totals = makeEl(doc, 'div', { className: 'rp-muted', text:
      `Duration ${(durationMs / 1000).toFixed(1)} s · ${frames} frames at ${clip.fps} fps · ${clip.shots.length} shot${clip.shots.length === 1 ? '' : 's'}` });

    const saved = store.list();
    const savedSel = makeEl(doc, 'select', { 'aria-label': 'Saved clips' },
      [makeEl(doc, 'option', { value: '', text: saved.length ? 'Choose a saved clip' : 'No saved clips yet' }),
        ...saved.map((c) => option(doc, c.id, c.name || c.id))]);
    const saveBtn = makeEl(doc, 'button', { type: 'button', text: 'Save', onclick: () => {
      try {
        store.save(clip);
        setMessage('Saved');
      } catch (err) {
        setMessage(err.message);
      }
      changed();
    } });
    const loadBtn = makeEl(doc, 'button', { type: 'button', text: 'Load', onclick: () => {
      const picked = savedSel.value ? store.get(savedSel.value) : null;
      if (picked) {
        setClip(picked);
        setMessage('Loaded');
      } else {
        setMessage('Pick a saved clip first');
        changed();
      }
    } });

    const validation = validateClip(clip);
    const validText = validation.ok ? 'Clip is valid' : validation.errors.join('; ');
    const exportBtn = makeEl(doc, 'button', { type: 'button', text: 'Export MP4', disabled: !validation.ok, onclick: () => {
      if (!validation.ok) return;
      onExport(clip);
    } });

    const transcriptLink = makeEl(doc, 'a', { text: 'Open transcript for this clip', href: '#', hidden: '' });
    if (typeof getTranscriptLink === 'function') {
      transcriptLink.setAttribute('href', String(getTranscriptLink(clip.transcript)));
      transcriptLink.removeAttribute('hidden');
    }

    return [
      makeEl(doc, 'div', { className: 'rp-row' }, [
        makeEl(doc, 'label', { text: 'Name ' }, [nameInput]),
        fpsSel,
        resSel,
        warn,
      ]),
      makeEl(doc, 'div', { className: 'rp-row' }, [
        markIn, makeEl(doc, 'span', { text: ` in ${inText} ` }),
        markOut, makeEl(doc, 'span', { text: ` out ${outText} ` }),
        addShot,
        makeEl(doc, 'label', { text: ' Motion blur ' }, [mbSel]),
      ]),
      shotList,
      totals,
      makeEl(doc, 'div', { className: 'rp-row' }, [
        savedSel, loadBtn, saveBtn,
      ]),
      makeEl(doc, 'div', { className: 'rp-row' }, [
        makeEl(doc, 'span', { className: validation.ok ? 'rp-muted' : 'rp-error', text: validText }),
        exportBtn,
        transcriptLink,
      ]),
      makeEl(doc, 'div', { className: 'rp-muted', role: 'status', text: message }),
    ];
  }

  function shotRow(shot, index) {
    const label = `${formatClock(shot.startT)}–${formatClock(shot.endT)} ${shot.rig.type}${shot.rig.agent ? ' ' + shot.rig.agent : ''}`;
    const speedInput = makeEl(doc, 'input', { type: 'number', min: '0.25', max: '60', step: 'any', value: String(shot.speed), 'aria-label': 'Shot speed' });
    speedInput.addEventListener('change', () => {
      shot.speed = Number(speedInput.value);
      changed();
    });
    const lensSel = makeEl(doc, 'select', { 'aria-label': 'Lens' }, LENS_OPTIONS.map((f) => option(doc, f, `${f} mm`, f === shot.lens.focalMm)));
    lensSel.addEventListener('change', () => {
      shot.lens.focalMm = Number(lensSel.value);
      changed();
    });

    const dof = shot.lens.dof;
    const dofBox = makeEl(doc, 'input', { type: 'checkbox', checked: dof.enabled, 'aria-label': 'Depth of field' });
    dofBox.addEventListener('change', () => {
      dof.enabled = dofBox.checked;
      changed();
    });
    const focusSel = makeEl(doc, 'select', { 'aria-label': 'Focus agent' }, [
      makeEl(doc, 'option', { value: '', text: 'no focus agent' }),
      ...controller.agentNames().map((n) => option(doc, n, n, n === dof.focusAgent)),
    ]);
    focusSel.addEventListener('change', () => {
      dof.focusAgent = focusSel.value || null;
      changed();
    });
    const apertureSel = makeEl(doc, 'select', { 'aria-label': 'Aperture' }, APERTURE_OPTIONS.map((f) =>
      option(doc, f, `f/${f}`, f === dof.aperture)));
    apertureSel.addEventListener('change', () => {
      dof.aperture = Number(apertureSel.value);
      changed();
    });

    const letterSel = makeEl(doc, 'select', { 'aria-label': 'Letterbox' }, LETTERBOX_OPTIONS.map((o) =>
      option(doc, o.value === null ? 'none' : o.value, o.label, o.value === shot.letterbox)));
    letterSel.addEventListener('change', () => {
      shot.letterbox = letterSel.value === 'none' ? null : Number(letterSel.value);
      changed();
    });

    const captions = makeEl(doc, 'input', { type: 'checkbox', checked: shot.captions, 'aria-label': 'Captions' });
    captions.addEventListener('change', () => {
      shot.captions = captions.checked;
      changed();
    });
    const overlayBoxes = ['names', 'needs', 'thoughts'].map((key) => {
      const box = makeEl(doc, 'input', { type: 'checkbox', checked: shot.overlays[key], 'aria-label': `Overlay ${key}` });
      box.addEventListener('change', () => {
        shot.overlays[key] = box.checked;
        changed();
      });
      return makeEl(doc, 'label', { text: ` ${key} ` }, [box]);
    });

    const up = makeEl(doc, 'button', { type: 'button', text: '↑', 'aria-label': 'Move shot up', disabled: index === 0, onclick: () => {
      [clip.shots[index - 1], clip.shots[index]] = [clip.shots[index], clip.shots[index - 1]];
      changed();
    } });
    const down = makeEl(doc, 'button', { type: 'button', text: '↓', 'aria-label': 'Move shot down', disabled: index === clip.shots.length - 1, onclick: () => {
      [clip.shots[index + 1], clip.shots[index]] = [clip.shots[index], clip.shots[index + 1]];
      changed();
    } });
    const del = makeEl(doc, 'button', { type: 'button', text: 'Delete', onclick: () => {
      clip.shots.splice(index, 1);
      changed();
    } });
    const preview = makeEl(doc, 'button', { type: 'button', text: 'Preview', onclick: () => {
      controller.seek(shot.startT);
    } });

    return makeEl(doc, 'li', { className: 'rp-shot' }, [
      makeEl(doc, 'div', { className: 'rp-row' }, [makeEl(doc, 'strong', { text: label }), preview, up, down, del]),
      makeEl(doc, 'div', { className: 'rp-row' }, [
        makeEl(doc, 'label', { text: 'Speed ' }, [speedInput]),
        makeEl(doc, 'label', { text: 'Lens ' }, [lensSel]),
        makeEl(doc, 'label', { text: 'Depth of field ' }, [dofBox, focusSel, apertureSel]),
        makeEl(doc, 'label', { text: 'Letterbox ' }, [letterSel]),
        makeEl(doc, 'label', { text: 'Captions ' }, [captions]),
        makeEl(doc, 'span', { text: 'Overlays' }),
        ...overlayBoxes,
      ]),
    ]);
  }

  function setClip(next) {
    clip = next;
    pendingIn = null;
    pendingOut = null;
    changed();
  }

  function dispose() {
    panel.remove();
  }

  render();
  return {
    dispose,
    getClip: () => clip,
    setClip,
  };
}
