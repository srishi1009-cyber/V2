/* ============================================================
   VISIONMATE AI — detection.js (AI Vision & Detection Engine)
   ============================================================ */
(function () {
  'use strict';
  const VM = (window.VM = window.VM || {});

  const TF_URL = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js';
  const COCO_URL = 'https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js';
  const TESS_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if (document.querySelector('script[data-vm-src="' + src + '"]')) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.crossOrigin = 'anonymous';
      s.setAttribute('data-vm-src', src);
      s.onload = () => resolve();
      s.onerror = () => { s.remove(); reject(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  const Detector = {
    model: null,
    loading: null,
    ocrWorker: null,

    async load(onStatus) {
      if (this.model) return;
      if (this.loading) return this.loading;
      this.loading = (async () => {
        if (onStatus) onStatus('Loading AI engine...');
        await loadScript(TF_URL);
        await loadScript(COCO_URL);
        await loadScript(TESS_URL);

        const tf = window.tf;
        try { await tf.setBackend('webgl'); } catch (e) { await tf.setBackend('cpu'); }
        await tf.ready();

        if (onStatus) onStatus('Loading COCO-SSD vision model...');
        this.model = await window.cocoSsd.load({ base: 'lite_mobilenet_v2' });

        if (onStatus) onStatus('Initializing OCR text reader...');
        try {
          this.ocrWorker = await window.Tesseract.createWorker('eng');
        } catch (err) {
          console.warn('OCR worker warning:', err);
        }

        if (onStatus) onStatus('AI Vision Ready');
      })().catch((err) => { this.loading = null; throw err; });
      return this.loading;
    },

    async detect(video) {
      if (!this.model || video.readyState < 2) return [];
      const preds = await this.model.detect(video, 15, 0.45);
      return preds.map(p => ({
        class: p.class,
        score: p.score,
        bbox: p.bbox
      }));
    },

    async readText(video) {
      if (!this.ocrWorker) return 'Text reader is still loading. Please try again.';
      try {
        const temp = document.createElement('canvas');
        temp.width = video.videoWidth || 640;
        temp.height = video.videoHeight || 480;
        const tctx = temp.getContext('2d');
        tctx.filter = 'grayscale(1) contrast(1.4)';
        tctx.drawImage(video, 0, 0, temp.width, temp.height);

        const { data: { text } } = await this.ocrWorker.recognize(temp);
        const cleaned = text.replace(/\s+/g, ' ').trim();
        return cleaned.length > 2 ? `The text reads: ${cleaned}` : 'No readable text found nearby.';
      } catch (e) {
        return 'Text scanning failed.';
      }
    }
  };

  VM.Detector = Detector;
})();