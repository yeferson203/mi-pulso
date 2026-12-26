import {
  SERVICE, TX, RX, START_PULSE, STOP_PULSE, GET_ACTIVITY, DEFAULTS, QUESTIONS,
  notification, chunks, parseAnswer, parsePacket, classify, triage, cleanPhone, buildMessage, smsLink,
} from './logic.js?v=2';

const $ = (id) => document.getElementById(id);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Datos guardados en este navegador ----------
const load = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const save = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { notice('No se pudo guardar: el navegador no lo permite o no tiene espacio.'); }
};
let settings = { ...DEFAULTS, ...load('settings', {}) };
let history = load('history', []);
let last = null; // última medición: { bpm, at }
let demo = false;

function notice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

function record(entry) {
  if (demo) return;
  history = [{ at: Date.now(), ...entry }, ...history].slice(0, 1000);
  save('history', history);
  renderHistory();
}

// ---------- Conexión con el reloj ----------
let device = null;
let tx = null;
let onPulse = null; // recibe cada pulso mientras se mide

function handlePacket(bytes) {
  const p = parsePacket(bytes);
  if (p?.type === 'pulse') onPulse?.(p.bpm);
  if (p?.type === 'activity') {
    const entry = { ...p, at: Date.now() };
    if (!demo) save('activity', entry);
    renderActivity(entry);
  }
}

function renderActivity(a) {
  // Los datos de otro día no se muestran como si fueran de hoy.
  const today = new Date().toLocaleDateString('sv');
  const valid = a && (demo || a.date === today);
  for (const k of ['steps', 'meters', 'kcal']) $(k).textContent = valid ? a[k].toLocaleString('es') : '--';
  $('activity-info').textContent = valid
    ? `Actualizado a las ${clock(a.at)}.`
    : tx ? 'Esperando al reloj. Si no aparece, camina un poco con el reloj puesto.' : 'Aparecerá cuando el reloj envíe los datos.';
}

// Bluetooth solo admite un envío a la vez: las órdenes hacen fila.
let queue = Promise.resolve();
function send(bytes) {
  if (demo) return Promise.resolve();
  const job = queue.then(async () => {
    for (const part of chunks(bytes)) {
      if (!tx) throw new Error('El reloj se desconectó.');
      if (tx.writeValueWithResponse) await tx.writeValueWithResponse(part);
      else await tx.writeValue(part);
    }
  });
  queue = job.catch(() => {});
  return job;
}

const requestActivity = () => { if (tx) send(GET_ACTIVITY).catch(console.warn); };
const showOnWatch = (text) => { if (tx && settings.watch) send(notification(text)).catch(console.warn); };

function onDisconnect() {
  tx = null;
  renderConnection();
}

async function connect() {
  notice('');
  if (!navigator.bluetooth) {
    notice('Este navegador no permite conectar el reloj. En iPhone abre esta página con la app Bluefy.');
    return;
  }
  $('connect').disabled = true;
  try {
    if (!device) {
      device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'Ultra' }], optionalServices: [SERVICE],
      });
      device.addEventListener('gattserverdisconnected', onDisconnect);
    }
    $('status').textContent = 'Conectando…';
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE);
    const rx = await service.getCharacteristic(RX);
    rx.addEventListener('characteristicvaluechanged', (e) => {
      const v = e.target.value;
      handlePacket(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    await rx.startNotifications();
    tx = await service.getCharacteristic(TX);
    renderActivity(load('activity', null));
    requestActivity();
  } catch (e) {
    try { device?.gatt.disconnect(); } catch { /* ya estaba desconectado */ }
    device = null; // permite elegir de nuevo
    tx = null;
    if (e.name !== 'NotFoundError') {
      notice('No se pudo conectar. Cierra HiWatch Pro y nRF Connect, acerca el reloj e inténtalo de nuevo.');
      console.warn(e);
    }
  } finally {
    $('connect').disabled = false;
    renderConnection();
  }
}

function renderConnection() {
  const on = demo || Boolean(tx);
  $('status').textContent = demo ? 'Modo de prueba' : on ? 'Reloj conectado' : 'Reloj sin conectar';
  $('demo-banner').hidden = !demo;
  $('connect').hidden = on;
  $('measure').hidden = !on;
  $('demo').hidden = Boolean(tx);
  $('demo').textContent = demo ? 'Salir de la prueba' : 'Probar sin reloj';
  if (!measuring && !last) {
    $('pulse-info').textContent = on ? 'Siéntate, ajusta el reloj y deja la mano quieta.' : 'Conecta el reloj para medir.';
  }
}

// ---------- Modo de prueba ----------
const demoBpm = Number(new URLSearchParams(location.search).get('demo')) || 75;
let demoTimer = 0;

function toggleDemo() {
  demo = !demo;
  clearInterval(demoTimer);
  last = null;
  $('bpm').textContent = '--';
  renderActivity(demo ? null : load('activity', null));
  if (demo) {
    handlePacket(Uint8Array.of(0xcd, 0, 0x11, 0x15, 1, 0x0c, 0, 0x0c, 0x35, 0x9a, 0, 0, 1, 0xd2, 0, 0, 1, 0x46, 0, 9));
    demoTimer = setInterval(() => {
      handlePacket(Uint8Array.of(0xcd, 0, 0x11, 0x15, 1, 0x0e, 0, 0x0c, 0x35, 0x9a, 0, 1, 0, 0, 0, 0, 0, 0, 0, demoBpm));
    }, 400);
  }
  notice('');
  renderConnection();
}

// ---------- Medición ----------
let measuring = false;

/** Mide una vez. El reloj repite valores viejos unos 10 s, por eso se descartan los primeros. */
async function measureOnce(label) {
  const [skip, enough, limit] = demo ? [500, 1500, 3000] : [12000, 25000, 60000];
  let bpm = 0;
  const t0 = Date.now();
  onPulse = (v) => { if (v > 0 && Date.now() - t0 >= skip) bpm = v; };
  try {
    await send(START_PULSE);
    for (;;) {
      const t = Date.now() - t0;
      if ((bpm && t >= enough) || t >= limit) break;
      if (!demo && !tx) throw new Error('El reloj se desconectó.');
      $('pulse-info').textContent = `${label} Deja la mano quieta.`;
      $('progress').value = Math.min(100, (t / enough) * 100);
      await wait(250);
    }
  } finally {
    onPulse = null;
    if (demo || tx) await send(STOP_PULSE).catch(() => notice('No se pudo detener la medición. Detenla en el reloj.'));
  }
  return bpm;
}

function showReading(bpm) {
  last = { bpm, at: Date.now() };
  $('bpm').textContent = bpm;
  record({ bpm });
}

async function measure() {
  if (measuring) return;
  measuring = true;
  prepareVoice();
  notice('');
  $('measure').disabled = $('demo').disabled = true;
  $('progress').hidden = false;
  let openQuestions = false;
  try {
    let bpm = await measureOnce('Midiendo…');
    if (!bpm) {
      $('pulse-info').textContent = 'No llegó ninguna lectura. Ajusta el reloj a la muñeca y vuelve a medir.';
      return;
    }
    showReading(bpm);
    if (classify(bpm, settings) !== 'ok') {
      const second = await measureOnce('Salió fuera de tu rango. Mido otra vez para confirmar.');
      if (second) showReading(second);
      // Sin segunda lectura no hay confirmación, pero igual se pregunta.
      openQuestions = !second || classify(second, settings) !== 'ok';
      bpm = second || bpm;
    }
    $('pulse-info').textContent = `${describe(bpm)} Medido a las ${clock(last.at)}.`;
  } catch (e) {
    console.warn(e);
    $('pulse-info').textContent = 'La medición se interrumpió. Vuelve a conectar el reloj e inténtalo otra vez.';
  } finally {
    measuring = false;
    $('measure').disabled = $('demo').disabled = false;
    $('progress').hidden = true;
    $('progress').value = 0;
    renderConnection();
    requestActivity();
  }
  if (openQuestions && !$('sos-dialog').open && !$('ask-dialog').open) startQuestions();
}

const describe = (bpm) => ({
  ok: 'Dentro de tu rango.', low: 'Por debajo de tu rango.', high: 'Por encima de tu rango.',
  'very-low': 'Muy bajo.', 'very-high': 'Muy alto.',
}[classify(bpm, settings)] ?? '');

// ---------- Preguntas de síntomas ----------
let answers = {};
let step = 0;
let pendingResult = null; // se guarda al cerrar, por si se corrige una respuesta

function prepareVoice() {
  // iOS solo deja hablar si la voz se activó con un toque.
  if (settings.voice && window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(''));
}
/** Lee el texto y llama a done una sola vez al terminar (o si la voz falla). */
function say(text, done = () => {}) {
  window.speechSynthesis?.cancel();
  if (!settings.voice || !window.speechSynthesis) { done(); return; }
  let called = false;
  const finish = () => { if (!called) { called = true; clearTimeout(timer); done(); } };
  const timer = setTimeout(finish, 3000 + text.length * 100);
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'es-CO';
  u.onend = u.onerror = finish;
  speechSynthesis.speak(u);
}

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recognizer = null;
let listenId = 0; // cambia al pasar de pregunta: anula lo que se escuchó antes

function stopListening() {
  listenId += 1;
  const r = recognizer;
  recognizer = null;
  try { r?.abort(); } catch { /* ya había terminado */ }
}

function listen() {
  stopListening();
  if (!settings.listen) return;
  if (!Recognition) { $('voice-state').textContent = 'Este navegador no reconoce la voz. Usa los botones.'; return; }
  const id = listenId;
  const finish = (message) => {
    if (id !== listenId) return;
    clearTimeout(timer);
    stopListening();
    $('voice-state').textContent = message;
  };
  // En algunos navegadores el micrófono nunca responde ni da error.
  const timer = setTimeout(() => finish('No te escuché. Toca Sí o No, o inténtalo otra vez.'), 9000);
  const r = new Recognition();
  recognizer = r;
  r.lang = 'es-CO';
  r.onresult = (e) => {
    const yes = parseAnswer(e.results[0][0].transcript);
    if (yes === null) { finish('No entendí. Di solo «sí» o «no», o toca un botón.'); return; }
    if (id !== listenId) return;
    finish(`Entendí: ${yes ? 'sí' : 'no'}.`);
    const now = listenId;
    setTimeout(() => { if (now === listenId) answer(yes); }, 1200);
  };
  r.onerror = (e) => finish(e.error === 'no-speech'
    ? 'No te escuché. Toca Sí o No, o inténtalo otra vez.'
    : 'No se pudo usar el micrófono. Toca Sí o No.');
  r.onend = () => finish('No te escuché. Toca Sí o No, o inténtalo otra vez.');
  $('voice-state').textContent = 'Escuchando… Di «sí» o «no».';
  try { r.start(); } catch { finish('No se pudo usar el micrófono. Toca Sí o No.'); }
}

/** Pulso reciente: una lectura de hace más de 10 minutos ya no orienta. */
const recentBpm = () => (last && Date.now() - last.at < 600000 ? last.bpm : 0);

function startQuestions() {
  answers = {};
  step = 0;
  pendingResult = null;
  $('ask-dialog').showModal();
  showQuestion();
}
function showQuestion() {
  stopListening();
  $('q-step').hidden = false;
  $('q-result').hidden = true;
  $('back').hidden = step === 0;
  $('listen').hidden = !settings.listen || !Recognition;
  $('voice-state').textContent = '';
  $('q-count').textContent = `Pregunta ${step + 1} de ${QUESTIONS.length}`;
  $('q-text').textContent = QUESTIONS[step].text;
  $('q-text').focus();
  showOnWatch(`${step + 1}/${QUESTIONS.length} ${QUESTIONS[step].short}`);
  const id = listenId;
  say(QUESTIONS[step].text, () => setTimeout(() => {
    if (id === listenId && $('ask-dialog').open) listen();
  }, 300));
}
function goBack() {
  step -= 1;
  delete answers[QUESTIONS[step].id];
  pendingResult = null;
  showQuestion();
}
function answer(yes) {
  stopListening();
  const q = QUESTIONS[step];
  answers[q.id] = yes;
  step += 1;
  // Con una señal de alarma no se sigue preguntando.
  if ((yes && q.red) || step === QUESTIONS.length) showResult();
  else showQuestion();
}
function showResult() {
  const r = triage(answers, recentBpm(), settings);
  $('q-step').hidden = true;
  $('q-result').hidden = false;
  $('r-title').textContent = r.title;
  $('r-text').textContent = r.text;
  $('r-sos').hidden = r.level !== 'urgent' && r.level !== 'today';
  $('r-title').focus();
  $('back').hidden = false;
  say(`${r.title}. ${r.text}`);
  showOnWatch(r.title);
  pendingResult = r.title;
}
function closeQuestions() {
  stopListening();
  window.speechSynthesis?.cancel();
  if (pendingResult) record({ result: pendingResult });
  pendingResult = null;
}

// ---------- Pedir ayuda ----------
let sosRequest = 0;

function openSos() {
  const id = ++sosRequest;
  if ($('ask-dialog').open) $('ask-dialog').close();
  closeQuestions();
  const bpm = demo ? 0 : recentBpm();
  const phone = cleanPhone(settings.phone);
  const fill = (coords) => {
    const msg = buildMessage({ bpm, time: last && clock(last.at), coords });
    $('sos-msg').textContent = msg;
    $('sms').href = smsLink(phone, msg);
  };
  fill();
  $('call').href = `tel:${cleanPhone(settings.emergency)}`;
  $('call').textContent = `Llamar al ${settings.emergency}`;
  $('sms-help').textContent = phone
    ? 'El mensaje no sale solo: tienes que tocar Enviar en Mensajes.'
    : 'No has guardado un contacto en Ajustes: tendrás que elegirlo en Mensajes. El mensaje no sale solo.';
  $('copy').textContent = 'Copiar mensaje';
  $('sos-dialog').showModal();

  if (!navigator.geolocation) {
    $('sos-loc').textContent = 'Este navegador no puede dar tu ubicación.';
    return;
  }
  $('sos-loc').textContent = 'Buscando tu ubicación… Puedes enviar el mensaje sin esperar.';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (id !== sosRequest) return;
      fill(pos.coords);
      $('sos-loc').textContent = 'Ubicación añadida al mensaje.';
    },
    () => {
      if (id === sosRequest) $('sos-loc').textContent = 'No se pudo obtener tu ubicación. Escribe dónde estás en el mensaje.';
    },
    { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
  );
}

async function copyMessage() {
  try {
    await navigator.clipboard.writeText($('sos-msg').textContent);
    $('copy').textContent = 'Mensaje copiado';
  } catch {
    $('copy').textContent = 'No se pudo copiar: mantén pulsado el texto';
  }
}

// ---------- Historial y ajustes ----------
const clock = (at) => new Date(at).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' });
let shown = 10;

function renderHistory() {
  $('history').replaceChildren(...history.slice(0, shown).map((h) => {
    const li = document.createElement('li');
    const what = document.createElement('span');
    const when = document.createElement('time');
    what.textContent = h.bpm ? `${h.bpm} por minuto` : `Síntomas: ${h.result}`;
    when.dateTime = new Date(h.at).toISOString();
    when.textContent = `${new Date(h.at).toLocaleDateString('es', { day: 'numeric', month: 'short' })}, ${clock(h.at)}`;
    li.append(what, when);
    return li;
  }));
  $('hist-empty').hidden = history.length > 0;
  $('clear').hidden = history.length === 0;
  $('more').hidden = history.length <= shown;
}

function fillForm() {
  const f = $('form').elements;
  for (const k of ['phone', 'emergency', 'low', 'high']) f[k].value = settings[k];
  for (const k of ['voice', 'listen', 'watch']) f[k].checked = settings[k];
}

function saveSettings(e) {
  e.preventDefault();
  const f = $('form').elements;
  const low = Number(f.low.value);
  const high = Number(f.high.value);
  const phone = cleanPhone(f.phone.value);
  const emergency = cleanPhone(f.emergency.value);
  let error = '';
  if (!(low >= 40 && low <= 90)) error = 'El límite bajo debe estar entre 40 y 90.';
  else if (!(high >= 80 && high <= 130)) error = 'El límite alto debe estar entre 80 y 130.';
  else if (low >= high) error = 'El límite bajo debe ser menor que el alto.';
  else if (f.phone.value.trim() && phone.length < 7) error = 'Revisa el teléfono de tu contacto: parece incompleto.';
  else if (!emergency) error = 'Escribe un número de emergencias.';
  if (error) { $('form-msg').textContent = error; return; }
  settings = { low, high, phone, emergency, voice: f.voice.checked, listen: f.listen.checked, watch: f.watch.checked };
  save('settings', settings);
  fillForm();
  $('form-msg').textContent = 'Ajustes guardados.';
}

// ---------- Eventos ----------
$('connect').onclick = connect;
$('measure').onclick = measure;
$('demo').onclick = toggleDemo;
$('ask').onclick = startQuestions;
$('yes').onclick = () => answer(true);
$('no').onclick = () => answer(false);
$('sos').onclick = $('r-sos').onclick = openSos;
$('copy').onclick = copyMessage;
$('form').onsubmit = saveSettings;
$('more').onclick = () => { shown += 20; renderHistory(); };
$('clear').onclick = () => {
  if (!confirm('¿Borrar todo el historial? No se puede recuperar.')) return;
  history = [];
  save('history', history);
  renderHistory();
};
for (const b of document.querySelectorAll('[data-close]')) {
  b.onclick = () => {
    const dialog = b.closest('dialog');
    dialog.close();
    if (dialog.id === 'ask-dialog') closeQuestions();
  };
}
$('back').onclick = goBack;
$('listen').onclick = () => { window.speechSynthesis?.cancel(); listen(); };
// También al cerrar con la tecla Escape o el gesto de volver.
$('ask-dialog').addEventListener('close', () => { if (!$('ask-dialog').open) closeQuestions(); });
window.addEventListener('pagehide', () => {
  closeQuestions();
  if (measuring) send(STOP_PULSE).catch(() => {});
});

fillForm();
renderHistory();
renderActivity(load('activity', null));
renderConnection();
