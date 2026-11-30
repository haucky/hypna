# Hypna – Einschlaf-Tagebuch

Eine Progressive Web App für das Einschlafen und Aufwachen. Du legst dich hin, tippst auf Start und sprichst, wann immer etwas auftaucht.

- **Nimmt nur auf, wenn du sprichst.** Stille, die länger als 5 Sekunden dauert, wird herausgeschnitten. Kürzere Pausen bleiben erhalten.
- **Fragt nach, wenn es lange still ist.** Nach 5 Minuten ohne Sprechen kommt leise eine Frage, etwa „Was ist gerade da?“. Danach hört die App weiter zu.
- **Die Fragen spricht Kyutai Pocket TTS**, direkt auf dem Handy und auf Deutsch. Vertont wird einmal, danach liegen die Audios lokal gespeichert vor.
- **Eine Aufnahme pro Session** als WAV. Die Nachfragen sind mit eingefügt, damit du beim Anhören weißt, worauf du geantwortet hast.

Es gibt keinen Server und keine Cloud. Aufnahmen, Nachfragen und Log liegen in der IndexedDB deines Browsers.

## Benutzung

Beim ersten Öffnen erklärt ein Willkommens-Bildschirm alles Schritt für Schritt (später über **Anleitung**). Kurz gefasst:

1. Als App zum Home-Bildschirm hinzufügen (iPhone: Safari › Teilen › „Zum Home-Bildschirm“) und von dort öffnen.
2. Kopfhörer rein, Handy ans Ladekabel, hinlegen, **Start**. Bewegung und Mikrofon erlauben.
3. Handy locker zwischen Zeige- und Mittelfinger halten, Hand neben dir auf der Matratze.
4. Wenn du eindöst, kippt das Handy. Nach 45 s kommt ein leiser Ton und eine geflüsterte Frage. Antworte laut und nimm das Handy wieder zwischen die Finger. Nach vier Fragen ist Schluss.
5. Morgens: Punkt unten links in den Kreis oben rechts ziehen, **Stopp & speichern**, Aufnahme anhören.

Die sechs Standardfragen sind mitgeliefert (Piper-Stimme „Thorsten“, flüsternd). Eigene Fragen lassen sich unter **Fragen › Eigene Fragen vertonen** mit Kyutai Pocket TTS auf dem Handy vertonen (einmalig ca. 180 MB). Ohne Vertonung liest die Sprachausgabe des Handys vor.

Funktioniert der Bewegungssensor nicht oder ist er abgeschaltet, fragt die App stattdessen nach 5 Minuten Stille.

## Einstellungen

| | Standard |
|---|---|
| Fragen, wenn das Handy kippt | an, ab 50° |
| Wartezeit nach dem Kippen | 45 s |
| Nach dem Start nicht auslösen | 30 s |
| Höchstens Fragen pro Nacht | 4 |
| Zusätzlich fragen nach Stille | aus |
| Stille entfernen ab | 5 s |
| Reihenfolge | der Reihe nach |
| Empfindlichkeit | 12 dB über dem Grundrauschen |
| Glockenton vor der Nachfrage | an |

Der Pegelbalken zeigt den aktuellen Pegel, das Grundrauschen (grau) und die Schwelle (weiß). Wird Rauschen fälschlich als Sprache erkannt, stell die Empfindlichkeit höher. Wird leises Sprechen verpasst, stell sie niedriger.

## Wichtige Einschränkungen

- **Die App muss im Vordergrund bleiben**, der Bildschirm bleibt an (schwarz). Gesperrte Bildschirme pausieren das Mikrofon.
- **Bluetooth-Kopfhörer** schalten bei offenem Mikrofon oft in den Headset-Modus. Der Klang wird schlechter, und meist nimmt das Mikrofon der Kopfhörer auf.
- **Speicher:** Die Aufnahme ist WAV mit 16 kHz, also etwa 2 MB pro Minute *gesprochener* Zeit. Stille kostet nichts.
- Pocket TTS läuft auf GitHub Pages in einem einzelnen Thread, weil dort die nötigen Server-Header fehlen. Die Vertonung von sechs Fragen dauert auf einem Handy etwa eine halbe bis zwei Minuten.

## Technik

| Datei | Inhalt |
|---|---|
| `app.js` | Ablauf, Aufnahme, Kipp-Erkennung, Fragen, Willkommen, Oberfläche |
| `detector.js` | Einschlaf-Erkennung über den Bewegungssensor (getestet) |
| `audio/` | mitgelieferte Standardfragen (MP3) |
| `audio-core.js` | Resampling, Sprach-Erkennung (VAD), Stille-Entfernung, WAV (ohne DOM, getestet) |
| `capture-worklet.js` | AudioWorklet für das Mikrofon |
| `tts.js` | Pocket TTS im Browser |
| `db.js` | IndexedDB |
| `vendor/` | gebündeltes [pocket-tts-onnx](https://github.com/thewh1teagle/pocket-tts-onnx) (CC BY 4.0) und [onnxruntime-web](https://github.com/microsoft/onnxruntime) (MIT) |
| `test/*.test.mjs` | Tests mit synthetischem Audio und Sensordaten |

Tests (Node 18+):

```
node --experimental-default-type=module test/audio-core.test.mjs
node --experimental-default-type=module test/detector.test.mjs
```

`vendor/` neu bauen:

```
npm i pocket-tts-onnx esbuild
npx esbuild node_modules/pocket-tts-onnx/dist/browser.js --bundle --format=esm --platform=browser --minify --outfile=vendor/pocket-tts.js
npx esbuild node_modules/pocket-tts-onnx/dist/worker.js --bundle --format=esm --platform=browser --minify \
  --external:module --external:fs --external:path --external:url --external:worker_threads --outfile=vendor/pocket-tts-worker.js
cp node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.{mjs,wasm} vendor/ort/
```

Nach Änderungen die Versionsnummer `CACHE` in `sw.js` erhöhen.

## Hinweis

Das ist ein Experimentier-Werkzeug, kein Medizinprodukt.
