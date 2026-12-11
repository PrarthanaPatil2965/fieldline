/* Fieldline voice input, shared by the response desk and the resident app.
 *
 * Path 1 (default): the browser's own speech engine (Chrome, Edge, Safari) with live text.
 * Path 2 (fallback): record a short clip, convert it to 16 kHz WAV, and transcribe it on our
 *   server through Sarvam (Indian languages). Used when the browser has no speech engine, or
 *   when the browser engine cannot reach its service. The API key never reaches the browser.
 */
(function () {
  'use strict';
  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  const ERRORS = {
    'not-allowed': 'Microphone is blocked. Click the lock/mic icon in the address bar and allow the microphone, then try again.',
    'service-not-allowed': 'This browser does not allow speech input here. Use Chrome or Edge on localhost or https, or type instead.',
    'no-speech': 'Did not hear anything. Tap the mic and speak a little closer.',
    'audio-capture': 'No microphone was found. Plug one in or type instead.',
    'language-not-supported': 'This language is not supported by the browser speech engine. Switch to English or type instead.'
  };
  let serverReady = null;
  function checkServer() {
    if (serverReady === null) {
      serverReady = fetch('./api/speech/status').then(function (r) { return r.ok ? r.json() : { configured: false }; })
        .then(function (j) { return !!j.configured; }).catch(function () { return false; });
    }
    return serverReady;
  }

  function attach(button, opts) {
    let mode = Speech && !/[?&]voice=server\b/.test(location.search) ? 'browser' : 'server';
    let rec = null, recorder = null, active = false, timer = null;

    button.addEventListener('click', async function () {
      if (active) { stop(); return; }
      if (!window.isSecureContext) {
        opts.error('Voice needs a secure page. Open http://localhost:4173 (or an https link); plain IP addresses block the microphone.');
        return;
      }
      if (mode === 'browser') { startBrowser(); return; }
      if (await checkServer() && window.MediaRecorder) { startServer(); return; }
      opts.error(Speech ? 'Voice service is unreachable right now. Please type the report.' : 'Voice input is not available in this browser. Use Chrome or Edge, or type instead.');
    });

    function stop() {
      if (rec) try { rec.stop(); } catch (_) { /* already stopped */ }
      if (recorder && recorder.state === 'recording') recorder.stop();
    }

    function startBrowser() {
      let finalText = '';
      rec = new Speech();
      rec.lang = opts.lang();
      rec.interimResults = true;
      rec.continuous = true;
      rec.maxAlternatives = 1;
      rec.onresult = function (e) {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i += 1) {
          const t = e.results[i][0].transcript;
          if (e.results[i].isFinal) finalText += t.trim() + ' '; else interim += t;
        }
        opts.text(finalText.trim(), interim.trim());
      };
      rec.onerror = async function (e) {
        if (e.error === 'aborted') return;
        if (e.error === 'network') {
          if (await checkServer() && window.MediaRecorder) {
            mode = 'server';
            opts.error('The browser speech service is unreachable. Tap the mic again to record and transcribe on the server instead.');
          } else {
            opts.error('Browser speech needs an internet connection to its speech service. Check the connection or type the report.');
          }
          return;
        }
        opts.error(ERRORS[e.error] || 'Voice capture stopped (' + e.error + '). Tap the mic to try again.');
      };
      rec.onend = function () { active = false; rec = null; opts.state('idle'); };
      try { rec.start(); active = true; opts.state('listening'); }
      catch (_) { active = false; opts.error('Could not start the microphone. Try again.'); }
    }

    async function startServer() {
      let stream;
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch (_) { opts.error(ERRORS['not-allowed']); return; }
      const chunks = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      recorder.onstop = async function () {
        clearTimeout(timer);
        stream.getTracks().forEach(function (t) { t.stop(); });
        active = false;
        opts.state('working');
        try {
          const wav = await toWav(new Blob(chunks, { type: recorder.mimeType }));
          const res = await fetch('./api/speech/transcribe?lang=' + encodeURIComponent(opts.lang()), { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
          const body = await res.json().catch(function () { return {}; });
          if (!res.ok) throw new Error(body.detail || 'Transcription failed.');
          if (!body.transcript) throw new Error('No speech was recognised. Try again a little closer to the mic.');
          opts.text(body.transcript, '');
        } catch (err) { opts.error(err.message || 'Transcription failed.'); }
        opts.state('idle');
      };
      recorder.start();
      active = true;
      opts.state('recording');
      timer = setTimeout(stop, 30000);
    }
  }

  async function toWav(blob) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    ctx.close();
    const rate = 16000;
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(decoded.duration * rate)), rate);
    const src = off.createBufferSource();
    src.buffer = decoded; src.connect(off.destination); src.start();
    const samples = (await off.startRendering()).getChannelData(0);
    const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const str = function (o, s) { for (let i = 0; i < s.length; i += 1) view.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, samples.length * 2, true);
    for (let i = 0; i < samples.length; i += 1) { const v = Math.max(-1, Math.min(1, samples[i])); view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true); }
    return view.buffer;
  }

  window.FieldlineVoice = { attach: attach, browserEngine: !!Speech };
})();
