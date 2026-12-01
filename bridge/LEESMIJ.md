# Fuel Run controller-bridge

Een browser kan niet zelf naar UDP luisteren. Deze kleine bridge doet dat voor het spel:
hij luistert op **UDP-poort 6001** naar de controller en geeft elk bericht via een WebSocket door aan Fuel Run.
Ook serveert hij het spel zelf op **poort 6002**.

## Starten
1. Installeer Node.js (versie 16 of nieuwer) via https://nodejs.org als dat nog niet op de computer staat.
2. Zet deze map op de computer die de UDP-berichten van de controller ontvangt.
3. Windows: dubbelklik `start-windows.bat`. Mac/Linux: `./start-mac-linux.sh`.
4. Het spel opent vanzelf in je browser op http://localhost:6002 (gebruik `--no-open` als je dat niet wilt).
   Open het spel:
   - op die computer: http://localhost:6002
   - op een telefoon of tablet in hetzelfde netwerk: http://<ip-adres-van-die-computer>:6002
     (het adres staat in het venster van de bridge)

Via de bridge staat de controller in het spel automatisch aan (CONFIG > Controller via UDP).
Speel je via https://meerservices.github.io/fuel-run op dezelfde computer, zet hem dan in CONFIG aan
met bridge-adres `ws://localhost:6002`.

## Berichten
`{"deviceNumber":1,"buttonNumber":3,"event":"pressStart"}` en `"pressEnd"`.
Knoppen: 0 omhoog · 1 links · 2 midden · 3 rechts · 4 omlaag.

In het spel: pijlen = vliegen, midden = vuren + bommen (en starten/overslaan),
omhoog + omlaag tegelijk = schild, links + rechts tegelijk = nuke.
In CONFIG kies je of het spel naar alle controllers luistert of alleen naar één apparaatnummer.

## Opties
`node fuel-run-bridge.js --udp 6001 --port 6002`

Laat Windows Firewall de verbinding toe als daarom gevraagd wordt (privénetwerk), anders komen de
UDP-berichten en de telefoon niet binnen.

## Knoplampjes
Het spel laat alleen de knoppen branden die je op dat moment kunt gebruiken. De bridge stuurt dat naar de
controller op **UDP-poort 6002**, naar het adres waar het laatste signaal van die controller vandaan kwam.
Uitzetten kan in het spel bij CONFIG → Controller → "Knoplampjes op de controller".

## Wat je in het venster ziet (gesplitst)
- **◀ 6001 IN** (groen): wat de controller naar het spel stuurt — knoppen, joysticks (max. 3 regels per seconde)
  en het touchpad (alleen neer en los, met het aantal sleepbewegingen). De gyro (30 per seconde) staat niet in het venster.
- **▶ 6002 UIT** (turquoise): wat het spel naar de controller stuurt — lampjes, lichtstrip en papierscherm.
  Knipperen en de vaste herhaling elke paar seconden worden niet steeds opnieuw getoond.
- Alleen één kant zien: start met `--log in` of `--log out` (of `--log none`).

## Monitor met twee kolommen
Open **http://localhost:6002/monitor**: links 6001 IN, rechts 6002 UIT, naast elkaar en live, met vinkjes per soort
(knoppen, joysticks, touchpad, gyro / lampjes, strip, papierscherm), PAUZE en WISSEN.
