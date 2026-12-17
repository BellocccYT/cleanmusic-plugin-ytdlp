# yt-dlp-Plugin für CleanMusic

Volle Titel von YouTube direkt in [CleanMusic](https://github.com/BellocccYT/cleanmusic):
Suche, Wiedergabe, Abgleich von 30-Sekunden-Vorschauen mit dem vollen Titel, YouTube-Mixes,
Charts und YouTube-Playlists per Link.

> [!WARNING]
> **Nutzung auf EIGENE VERANTWORTUNG und EIGENES RISIKO.**
>
> - **yt-dlp wird benötigt und ist NICHT enthalten.** Dieses Plugin ruft nur das
>   [yt-dlp](https://github.com/yt-dlp/yt-dlp) auf, das du selbst installiert hast. Ohne yt-dlp tut es nichts.
> - YouTube erlaubt in seinen Nutzungsbedingungen keinen Zugriff über Drittprogramme wie yt-dlp.
>   Ob du es nutzt, entscheidest du selbst. Informiere dich über die Regeln und Gesetze, die für dich gelten.
> - Nur für private Nutzung. Streams werden nicht gespeichert. Heruntergeladen wird nur, was YouTube selbst
>   als Creative Commons kennzeichnet (Cutter-Modus).
> - Nicht Teil der CleanMusic-App und nicht mit ihr ausgeliefert. Ohne Gewähr, ohne Anspruch auf Support
>   oder Updates.

## Download

**[Neueste Version herunterladen](https://github.com/BellocccYT/cleanmusic-plugin-ytdlp/releases/latest)**
– entweder direkt `ytdlp.js` oder `CleanMusic-yt-dlp-Plugin.zip` (Plugin + Anleitung).

Plugins laufen in CleanMusic mit vollen Rechten auf deinem PC. Lade die Datei nur von hier.
Die SHA-256-Prüfsumme jeder Datei steht auf der Release-Seite.

## Installation

1. **yt-dlp installieren** (Windows, PowerShell):

   ```powershell
   winget install yt-dlp.yt-dlp
   ```

   winget bringt Deno und FFmpeg mit, die yt-dlp für YouTube braucht.
   Linux/macOS: Paketmanager, `pipx install yt-dlp` oder Homebrew, plus Deno.

2. **CleanMusic** öffnen: *Einstellungen → Plugins → „Plugin-Datei hinzufügen …“* und `ytdlp.js`
   auswählen (oder die Datei auf den Plugin-Bereich ziehen).
3. Das Plugin erscheint **ausgeschaltet**. Einschalten und die Rückfrage bestätigen.
4. Die Plugin-Karte zeigt „yt-dlp ‹Version›“. Wenn nicht: „Erneut suchen“ oder „yt-dlp-Datei wählen …“.

Empfohlen: CleanMusic 2.x – [Download](https://bellocccyt.github.io/cleanmusic/).

## Klangqualität & YouTube Premium (ab 1.7.0)

In der Plugin-Karte unter *Einstellungen → Plugins*:

- **Audio-Qualität:** „Beste – Opus bevorzugt“ (Standard) nimmt die beste freie Fassung. Opus klingt bei
  gleicher Bitrate besser als AAC; meist sind es 130–160 kbps. „AAC/m4a“ verhält sich wie bis 1.6.
- **YouTube Premium (optional, Standard aus):** Mit Cookies deines **eigenen** Premium-Kontos holt
  yt-dlp die Premium-Audiospur von YouTube Music (bis ca. 256 kbps).
  - *Cookies aus Firefox:* in Firefox bei music.youtube.com angemeldet sein.
  - *cookies.txt:* Chrome/Edge sperren das direkte Auslesen unter Windows. Exportiere dort eine
    `cookies.txt` (Netscape-Format) von music.youtube.com und wähle sie mit „cookies.txt wählen …“.
  - Die Plugin-Karte zeigt nach dem ersten Titel, ob wirklich Premium-Audio ankam.
  - **„Premium-Abruf fehlgeschlagen … yt-dlp aktualisieren“:** Angemeldete Abrufe brauchen den aktuellen
    JavaScript-Löser von yt-dlp. Aktualisieren mit `winget upgrade yt-dlp.yt-dlp` und – falls du das
    Python-Modul nutzt – `python -m pip install -U "yt-dlp[default]"`, dann in der Plugin-Karte „Erneut suchen“.
    Bis dahin laufen die Titel ab 1.7.1 automatisch ohne Premium weiter.

> [!CAUTION]
> Cookies sind so geheim wie dein Passwort. Die Datei bleibt auf deinem PC; yt-dlp bekommt je Abruf eine
> Kopie, die danach gelöscht wird. YouTube kann Abrufe mit Cookies erkennen und Konto oder IP
> einschränken – nutze das nur, wenn du das Risiko für dein Konto in Kauf nimmst.

## Tipps

- **Schneller laden:** `python -m pip install -U yt-dlp` – startet etwa doppelt so schnell,
  das Plugin nimmt es automatisch.
- **YouTube geht plötzlich nicht mehr?** yt-dlp aktualisieren: `winget upgrade yt-dlp.yt-dlp` bzw. `yt-dlp -U`.
- **Plugin aktualisieren:** neue `ytdlp.js` wieder über „Plugin-Datei hinzufügen …“ wählen und überschreiben.

## Technik

- Aufrufe über `execFile` mit Argument-Array (keine Shell), Video-IDs werden geprüft.
- yt-dlp liefert nur Metadaten und die Audio-Adresse; CleanMusic streamt sie wie jede andere URL.
  Auf die Festplatte wird nichts geschrieben – außer beim Cutter-Download von Videos, die YouTube als
  Creative Commons kennzeichnet (mit Credit-Datei).
- Ab 1.6.0 nennt das Plugin Codec und Bitrate des Streams und alle Audio-Fassungen eines Videos
  (z. B. Opus 46/61/129 kbps, AAC 49/130 kbps). CleanMusic ab 2.17 zeigt damit die Qualität an und
  lässt dich die Fassung wählen – ältere CleanMusic-Versionen ignorieren die Angaben einfach.
- CleanMusic-Plugin-API v2 (ab 1.7.0, für die Einstellungsfelder), eine einzige Datei ohne Abhängigkeiten.

## Lizenz

[MIT](LICENSE)

---

## English

**yt-dlp plugin for [CleanMusic](https://github.com/BellocccYT/cleanmusic)** – full YouTube tracks inside
CleanMusic: search, playback, matching 30-second previews to the full track, YouTube mixes, charts and
YouTube playlists by link.

> [!WARNING]
> **Use at YOUR OWN RESPONSIBILITY and YOUR OWN RISK.**
>
> - **yt-dlp is required and is NOT included.** This plugin only calls the
>   [yt-dlp](https://github.com/yt-dlp/yt-dlp) you installed yourself. Without yt-dlp it does nothing.
> - YouTube's terms of service do not allow access through third-party programs such as yt-dlp.
>   Whether you use it is your decision. Check the rules and laws that apply to you.
> - Private use only. Streams are not saved. Only videos that YouTube itself marks as Creative Commons
>   can be downloaded (cutter mode).
> - Not part of the CleanMusic app and not shipped with it. No warranty, no claim to support or updates.

**Install:** `winget install yt-dlp.yt-dlp` (brings Deno and FFmpeg) → CleanMusic *Settings → Plugins →
“Add plugin file …”* → pick `ytdlp.js` → turn it on and confirm the prompt. The plugin's own buttons are
German: „Erneut suchen“ (search again) and „yt-dlp-Datei wählen …“ (choose yt-dlp file).

**Quality (1.7.0):** in the plugin card, “Audio-Qualität” prefers Opus (best free quality, usually
130–160 kbps). Optional and off by default: “YouTube Premium” uses cookies of your **own** Premium
account (Firefox or an exported `cookies.txt` from music.youtube.com) for the premium audio track
(up to about 256 kbps). Cookies are as secret as your password, and YouTube may restrict accounts or
IPs that fetch with cookies – at your own risk. If the card says “Premium-Abruf fehlgeschlagen … yt-dlp aktualisieren”, update yt-dlp (`winget upgrade yt-dlp.yt-dlp`, and `python -m pip install -U "yt-dlp[default]"` for the Python module) and press “Erneut suchen”; until then titles play without Premium.

Since 1.6.0 the plugin reports codec and bit rate of the stream and every audio version of a video;
CleanMusic 2.17 and later shows the quality and lets you pick a version (older versions ignore it).

**[Download the latest release](https://github.com/BellocccYT/cleanmusic-plugin-ytdlp/releases/latest)** –
only from here; the SHA-256 of every file is shown on the release page.
