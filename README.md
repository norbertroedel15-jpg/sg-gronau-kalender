# Vereinskalender SG Gronau · Abteilung Fußball

Gemeinsamer Kalender mit echter Anmeldung und dauerhafter Datenspeicherung.

## Empfohlener kostenloser Betrieb: Cloudflare

Die Cloudflare-Version ist für Workers Free mit D1 vorbereitet, werbefrei und unabhängig von der Vereinshomepage. Live: https://sg-gronau-kalender.norbertroedel15.workers.dev/. Die vollständige Einrichtung steht in [CLOUDFLARE.md](CLOUDFLARE.md). Für die Veröffentlichung ist ein kostenloses Cloudflare-Konto erforderlich; keine kostenpflichtige Buchung erfolgt durch den Code.

- Worker-API mit D1 statt einer flüchtigen lokalen Datei.
- Geschützte erstmalige Einrichtung im Browser.
- Personen per einmaligem Einladungslink einladen; sie wählen ihr Passwort selbst. Links gelten sieben Tage, können ersetzt oder widerrufen werden.
- Bestehenden Personen Links für ein neues eigenes Passwort geben und Mitglieder sperren. Kein automatischer E-Mail-Versand.
- Acht farbige Mannschaftskacheln mit **Training** und **Spiel**, passenden Spielarten und wöchentlichen Serien mit mehreren Wochentagen, Enddatum sowie Einzel- und Serienbearbeitung.
- Internes Kontaktbuch mit freiwilligen eigenen Einträgen, Suche und Verwaltungsrechten; Kontaktdaten nur für angemeldete Mitglieder.
- Eigene Terminarten mit Namen und Farbe anlegen, bearbeiten und ausblenden; vorhandene Termine bleiben erhalten.
- Abgleich jede Minute, nur für den sichtbaren Monat; Pause in verborgenen Tabs.
- Tests: `npm test`, `npm run lint`, `npm run cf:check`.

Die folgenden Hinweise beschreiben die weiterhin verfügbare **alternative Node-/Docker-Version**.

## Was funktioniert?

- Jede Person bekommt ein eigenes Konto. Keine öffentliche Registrierung.
- Die Vereinsverwaltung legt weitere Zugänge im Kalender an.
- Alle angemeldeten Personen sehen denselben Kalender und können alle Termine anlegen, bearbeiten und löschen.
- Neue Termine sind sofort gespeichert. Andere geöffnete Kalender gleichen sich jede Minute ab; „Aktualisieren“ lädt sofort.
- Monat wechseln, Terminarten filtern, Details öffnen und auf Handy oder Computer nutzen.
- Passwörter werden mit scrypt gehasht, Sitzungscookies sind HttpOnly; Sitzungen enden nach 24 Stunden.
- Gleichzeitige Änderungen werden erkannt. Bei einem Konflikt den Termin neu öffnen.
- Der echte Kalender beginnt leer. Die alten Beispiele werden nicht als echte Vereinstermine übernommen.

## Wichtig für den gemeinsamen Betrieb

Der Code ist für einen einzelnen dauerhaft laufenden Server mit **Node.js 24** und einem **dauerhaften Datenträger** vorgesehen. Alle Personen öffnen dieselbe HTTPS-Adresse. GitHub speichert den Programmcode; GitHub Pages kann diese Serveranwendung nicht betreiben.

Es ist noch kein Online-Hostingkonto verbunden. Eine Veröffentlichung muss im gewünschten Hostingkonto erfolgen. Kosten hängen vom Anbieter ab. Keine Passwörter in GitHub oder im Chat hinterlegen.

## Lokal starten (für die Einrichtung)

```bash
npm ci
```

Ein erstes Verwaltungskonto anlegen. Im Terminal wird das Passwort verdeckt abgefragt:

```bash
read -r -p 'E-Mail: ' ADMIN_EMAIL
read -r -s -p 'Passwort (mindestens 12 Zeichen): ' ADMIN_PASSWORD
printf '\n'
export ADMIN_EMAIL ADMIN_PASSWORD
npm run admin
unset ADMIN_EMAIL ADMIN_PASSWORD
npm run build
npm start
```

Danach http://127.0.0.1:3000 öffnen und anmelden. Über „Zugänge verwalten“ weitere Personen hinzufügen. Zugangsdaten persönlich weitergeben; keine Sammelkonten verwenden.

Zum Entwickeln: `npm run server` und in einem zweiten Terminal `npm run dev`. Vite leitet `/api` an Port 3000 weiter.

## Online veröffentlichen

Ein Node-/Docker-Webdienst mit persistentem Datenträger und HTTPS wird benötigt, zum Beispiel ein entsprechender Tarif bei Render oder ein eigener Server. Die Anwendung auf **einer Instanz** betreiben. Keine flüchtige Serverless-Funktion verwenden.

Konfiguration:

| Variable | Bedeutung |
| --- | --- |
| `NODE_ENV` | Im Onlinebetrieb `production`; aktiviert Secure-Cookies, benötigt HTTPS |
| `HOST` | Beim Hoster `0.0.0.0` |
| `PORT` | Vom Hoster vorgegeben oder `3000` |
| `DB_PATH` | Datei auf dauerhaftem Datenträger, zum Beispiel `/app/data/calendar.sqlite` |
| `APP_ORIGIN` | Exakte öffentliche Adresse ohne abschließenden Schrägstrich, z. B. `https://kalender.beispiel.de` |

Ohne Docker: Build `npm ci && npm run build`, Start `npm start`. Node.js 24 verwenden. Mit Docker: die beigefügte Dockerfile verwenden und einen beschreibbaren Datenträger unter `/app/data` einhängen (Benutzer `node`, UID 1000).

Das erste Verwaltungskonto **einmalig auf dem Server** mit `npm run admin` beziehungsweise `node server/server.mjs --create-admin` anlegen. Dabei `ADMIN_EMAIL` und `ADMIN_PASSWORD` vorübergehend im geschützten Terminal setzen, wie oben beschrieben. Dieselbe `DB_PATH` wie beim laufenden Dienst verwenden. Danach die Variablen entfernen.

## Passwort vergessen / Person verlässt den Verein

Der aktuelle Stand bietet keinen E-Mail-Passwortversand und keine selbstständige Passwortwiederherstellung. Die Serververwaltung kann mit `--reset-password` ein neues Passwort setzen und beendet dabei alle Sitzungen dieses Kontos:

```bash
# ADMIN_EMAIL und ADMIN_PASSWORD wie oben verdeckt abfragen und exportieren
node server/server.mjs --reset-password
unset ADMIN_EMAIL ADMIN_PASSWORD
```

Um ein Konto zu sperren: `ACCOUNT_EMAIL` im Serverterminal setzen, dann `node server/server.mjs --disable-user` ausführen. Das Konto bleibt als gesperrt erhalten, alle Sitzungen werden beendet. Der letzte aktive Administrator kann nicht gesperrt werden. Zum Entsperren das Passwort wie oben zurücksetzen.

## Sicherung

Die Datei unter `DB_PATH` enthält die Vereinsdaten und muss regelmäßig gesichert werden. Für eine einfache konsistente Dateisicherung den Dienst stoppen und den ganzen Datenordner (einschließlich gegebenenfalls vorhandener `-wal`/`-shm`-Dateien) kopieren. Alternativ SQLite-Onlinesicherung verwenden. Wiederherstellung regelmäßig prüfen. Datenbank und Sicherungen nicht auf GitHub hochladen.

## Prüfung

```bash
npm test
npm run lint
npm run build
```

Der Integrationstest prüft zwei getrennte Konten, gemeinsame Termine, Eingabeprüfung, Zugriffsschutz, fremde Herkunft, Bearbeitungskonflikte, Abmelden und Datenerhalt nach Neustart. Noch nicht enthalten: getrennte Lese-/Schreibrollen, Serientermine, automatische E-Mails und Mannschaftsverwaltung.

### Internes Postfach (Cloudflare)

Angemeldete Mitglieder öffnen „Nachrichten“ in der Kopfzeile oder „Nachricht schreiben“ im Kontaktbuch. Empfänger können auch ohne Kontakteintrag gewählt werden. Direkte Gespräche, Antworten, ungelesene Nachrichten und seitenweise ältere Nachrichten werden in D1 gespeichert (Migration `0007_messages.sql`). Nur die beteiligten Konten können den jeweiligen Verlauf über die API lesen; Administratoren haben kein zusätzliches Leserecht. Es gibt keinen E-Mail-Versand und keine Ende-zu-Ende-Verschlüsselung. Gesperrte Konten können weder lesen noch senden und keine neuen Nachrichten empfangen; der Verlauf bleibt für den anderen Gesprächsteilnehmer erhalten. Im sichtbaren Kalender werden neue Nachrichten etwa alle 20 Sekunden abgefragt. Das Handbuch beschreibt die Bedienung.

Senden ist auf 100 Nachrichten pro Nutzer in 15 Minuten begrenzt. Eine Sende-ID verhindert doppelte Nachrichten bei unveränderten Wiederholungsanfragen. Nachrichten bleiben gespeichert; eine Löschfunktion ist nicht enthalten.

Die Startseite zeigt die Anzahl eigener ungelesener empfangener Nachrichten sowie eigene noch ungelesene gesendete Nachrichten je Empfänger, ohne Nachrichtentext. Alle freigeschalteten Nutzer können im Postfach mehrere Empfänger (bis zu 50) frei auswählen. Der Sammelversand erstellt getrennte private Kopien; Antworten und Lesestatus bleiben je Einzelgespräch getrennt. Ein Batch wird in einer D1-Transaktion geschrieben, wiederholte identische Anfragen erzeugen keine zusätzlichen Kopien. Sammelversand ist auf 20 Anfragen pro Nutzer in 15 Minuten begrenzt.

### Hinweise auf neue Termine

Migration `0008_event_notices.sql` ergänzt einen gemeinsamen Ereignisdatensatz pro neuem Termin bzw. neuer Serie und eigene Empfangs-/Gesehen-Einträge für alle anderen zu diesem Zeitpunkt aktiven Nutzer. Die Erstellung von Termin/Serie und Hinweisen erfolgt in derselben D1-Transaktion. Vorhandene Termine und Änderungen erzeugen keine nachträglichen Hinweise. Neue Nutzer bekommen keine alten Meldungen. Hinweise zeigen einen Schnappschuss von Titel, Terminart/Farbe, Datum, Uhrzeit, Ort und Ersteller; die Verknüpfung öffnet den aktuellen Termin. Nach dem Löschen eines Serientermins wird auf einen noch vorhandenen Termin derselben Serie verwiesen. Der Gesehen-Status gehört ausschließlich zum angemeldeten Empfänger. Die Oberfläche fragt etwa alle 20 Sekunden und beim Zurückkehren zur Seite ab. Ungesehene Hinweise bleiben bis zum Bestätigen erhalten und erscheinen auch nach einer späteren Anmeldung. Kein E-Mail- oder Browser-Push-Versand.

### Einladungen mit persönlichem Outlook-Konto

Die zusätzliche Outlook-Anbindung ist ausschließlich für Administratoren vorgesehen. Die Absenderadresse wird ausschließlich in den geschützten Einrichtungseinstellungen des Administrators gespeichert. Der Einbau allein aktiviert keinen Versand. Erforderlich sind eine eigene Microsoft-App-Registrierung (persönliche Konten, öffentliche Clientflows erlaubt), deren öffentliche Client-ID und eine ausdrückliche Freigabe durch den Mailboxinhaber im Microsoft-Gerätecodeverfahren. Kein Kennwort und kein Clientschlüssel werden im Kalender eingegeben. Die Einrichtungshilfe steht unter „Zugänge verwalten“ → „Einladungen per E-Mail“. Ohne erreichbare App-Registrierung/Verzeichnis und Microsoft-Freigabe bleibt der automatische Versand inaktiv.

Migration `0009_outlook.sql` speichert Verbindungsdaten pro Administrator. Gerätecode und Zugangs-/Refresh-Token werden mit AES-GCM verschlüsselt; der Schlüssel wird über HKDF mit eigenem Kontext aus dem vorhandenen `PASSWORD_PEPPER` abgeleitet. Bei Rotation des Peppers ist eine erneute Outlook-Verbindung erforderlich. Gerätecodes laufen ab; Pollingintervalle werden serverseitig eingehalten. Die Kontoidentität wird über Microsoft Graph gegen die vorgesehene Absenderadresse geprüft. Normale Nutzer erhalten für sämtliche Einrichtungs- und Versandendpunkte HTTP 403.

Versendet werden ausschließlich gültige Einladungslinks aus der eigenen D1-Datenbank an die dazugehörige registrierte Nutzeradresse. Microsoft Graph `/me/sendMail` sendet als verbundenes Konto und speichert im Ordner „Gesendet“. Freie Empfänger, freie Nachrichtentexte und gefälschte Absender sind nicht vorgesehen. Ein Microsoft-Status 202 bestätigt die Annahme, nicht die Zustellung. Bei Zeitüberschreitung ist der Versandstatus unklar; vor einem erneuten Versuch „Gesendet“ prüfen. Fehler erhalten den Einladungslink für manuelles Weitergeben. Versand ist auf 20 Anfragen je Administrator in 15 Minuten begrenzt. „Outlook trennen“ entfernt die gespeicherte Verbindung; die Microsoft-Berechtigung muss bei Bedarf zusätzlich im Microsoft-Konto widerrufen werden.

Die Tests verwenden ausschließlich einen lokalen Microsoft-Nachbau: keine realen Anmeldungen oder E-Mails. Produktivversand kann erst nach der Einrichtung mit dem Kontoinhaber geprüft werden.

### Teilnehmer entfernen und erneut einladen

Migration `0010_remove_members.sql` ergänzt `users.deleted_at`. Nur Administratoren können Teilnehmer nach einer gesonderten Bestätigung aus der Zugangsverwaltung entfernen. Eigene Konten und Administratorkonten sind ausgeschlossen. Die Aktion deaktiviert das Konto dauerhaft, macht Sitzungen und Einladungslinks ungültig, entfernt Kontakt und Terminhinweis-Zuordnungen und ersetzt Namen/E-Mail durch eine gesperrte technische Zuordnung. Damit wird die ursprüngliche E-Mail-Adresse für ein neues Konto frei. Alte private Gespräche bleiben dem jeweiligen Gesprächspartner unter „Entfernter Teilnehmer“ erhalten; die technische ID wird nicht wiederverwendet. Neu angelegte Konten erhalten keinen Zugriff auf diese Gespräche. Gemeinsame Termine einschließlich ihrer bisherigen Erstellerangaben bleiben unverändert.

Zum Wiederherstellen eines Zugangs ist Löschen nicht erforderlich: „Neuen Zugangslink erstellen“ stellt auch für gesperrte Konten einen Link aus, dessen Annahme das Konto wieder aktiviert. Die Einladungseingabe erkennt in der geladenen Benutzerliste bereits vorhandene E-Mail-Adressen und erstellt dafür einen neuen Link statt eines Doppelkontos. Ein Link wird nur auf gesonderten Versandwunsch und mit verbundener Outlook-Anbindung per E-Mail versendet.
