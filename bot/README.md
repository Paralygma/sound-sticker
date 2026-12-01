# Sound Sticker bot

Kiçik, özünə məxsus WhatsApp köməkçisi: çatda bir videoya `.ssticker` yazanda həmin videonu **əsl səsli stikerə** çevirib həmin çata göndərir.

## Niyə bot lazımdır

WhatsApp-da səs stikeri bir fayl deyil: stiker WebP-si ilə audio ayrı-ayrı yüklənir və **mesajın içində** (`Message.audioStickerMessage` → `stickerMessage.audioMessage`) bir-birinə bağlanır. Brauzerdən bunu göndərmək üçün rəsmi API yoxdur, ona görə də stiker yalnız WhatsApp-ın öz redaktorundan və ya bağlanmış cihazdan (bu bot kimi) göndərilə bilər. Bot məhz bu bağlanmış cihaz rolunu oynayır — telefonun əsas cihaz olaraq qalır.

## Nə edir

1. Çatda video + caption `.ssticker` (və ya özünə yazdığın çata istənilən video) gəlir.
2. Videodan 512×512 kvadrat animasiyalı WebP (≤ 1 MB, EXIF stiker metadatası ilə) və ayrıca Ogg/Opus mono 32 kbps səs (≤ 10 saniyə) hazırlanır.
3. İkisi `audioStickerMessage` zərfi ilə göndərilir — alıcı stikerdəki səs ikonuna toxunanda eşidir.

## Quraşdırma

Node.js 20+ lazımdır; FFmpeg bot özü ilə gəlir (`ffmpeg-static`).

```bash
cd bot
npm install
cp .env.example .env   # istəyə görə redaktə et
npm start
```

İlk işə salmada terminalda QR kod çıxır: telefonda **WhatsApp → Bağlı cihazlar → Cihaz bağla** ilə skan et. Alternativ olaraq `.env`-də `PAIRING_NUMBER` yazsan, terminal 8 rəqəmli kod göstərəcək.

## İstifadə

- Hər hansı çatda (və ya özünə yazdığın çatda) video göndər, caption-a `.ssticker` yaz.
- Bot ⏳ reaksiyası qoyur, hazır olanda əsl səsli stikeri göndərir və ✅ qoyur.
- Videounu əvvəlcə saytdaki studiyada kəsib mətn yazsan, daha yaxşı nəticə alınır: **`sound-sticker.mp4`** faylını birbaşa bu çata göndər.

## Yoxlanılan və yoxlanılmayan

`npm run check` bunları real olaraq yoxlayır: test videosunun çevrilməsi, WebP-nin 512×512 animasiyalı olması, EXIF blokunun varlığı, səsin mono 48 kHz Opus olması və protobuf-da `134 → 1 → 26 (stiker) → 26 (səs)` zəncirinin `deviceSentMessage` zərfində qalması.

Yoxlanılmayan: real telefona çatdırılma — bunun üçün canlı WhatsApp hesabı lazımdır, avtomatik test edilə bilməz. İlk sınaqda stikeri özünə göndər və səsin eşidildiyini yoxla.

## Vacib xəbərdarlıqlar

- Bu, **rəsmi olmayan** WhatsApp bağlantısıdır (Baileys). Meta bunu rəsmən dəstəkləmir; nadir hallarda hesab məhdudiyyəti riski var. Ən azı risk üçün botu ayrıca nömrədə işlətmək daha təhlükəsizdir.
- Alıcının WhatsApp versiyası səs stikerlərini dəstəkləməlidir (Android beta 2.26.47+, iOS 26.46.10+). Köhnə versiyada stiker görünür, amma səs ikonu/oxutma olmaya bilər.
- `auth/` qovluğunda cihaz açarları var — onu heç vaxt paylaşma və git-ə əlavə etmə.
- Proses dayananda bot da dayanır; telefon bağlı olsa da işləməyə davam edir.
