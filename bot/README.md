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

## Telefonda istifadə (iki yol)

**A) Bot kompüterdə/serverdə, telefon isə adi WhatsApp-la (tövsiyə olunur).**

Bot Node.js prosesidir, telefonda dövlətli deyil; telefon isə yalnız adi WhatsApp işlədir. Kompüterdə bir dəfə `npm start` edib bağla, sonra **telefonunla** istənilən çatda video göndərib `.ssticker` yaz — stiker telefona gəlir. Kompüter (və ya server) işləməyə davam etməlidir; ona görə də daimi işləyən kompüter/Ucuz VPS daha rahatdır.

**B) Bot Android telefonda özü (Termux).** Yalnız Android üçün: Termux-da Node.js və ffmpeg quraşdır, sistem FFmpeg-i göstər.

```bash
pkg install nodejs ffmpeg
git clone <repo> && cd sound-sticker/bot
npm install
cp .env.example .env
# .env-ə yaz:
# FFMPEG_PATH=$PREFIX/bin/ffmpeg
# FFPROBE_PATH=$PREFIX/bin/ffprobe
npm start
```

iPhone-da Termux yoxdur; iPhone üçün A yolu (bot başqa yerdə) və ya soundsticker.app kimi hazır bot qalır.

## İstifadə

- Hər hansı çatda (və ya özünə yazdığın çatda) video göndər, caption-a `.ssticker` yaz.
- Bot ⏳ reaksiyası qoyur, hazır olanda əsl səsli stikeri göndərir və ✅ qoyur.
- Videounu əvvəlcə saytdaki studiyada kəsib mətn yazsan, daha yaxşı nəticə alınır: **`sound-sticker.mp4`** faylını birbaşa bu çata göndər.

## Özünü yoxlama (doctor)

Bir şey işləmirsə, əvvəlcə bunu işə sal:

```bash
npm run doctor
```

O, Node versiyasını, `ffmpeg`/`ffprobe`-un tapılıb-tapılmadığını, `libwebp_anim` və `libopus`
kodeklərini, WhatsApp cihazının qeydiyyatını (`auth/creds.json`) yoxlayır və 2 saniyəlik test
videosunu çevirib nəticəni ölçür (512×512, animasiya, ≤495 KB, mono 48 kHz Opus). Uğursuz
yoxlama konkret nəyin çatışmadığını göstərir — məsələn Termux-da `libwebp` olmayan ffmpeg.

## Səs rədd olunarsa

WhatsApp bəzən səsli stiker zərfini rədd edir (`smax-invalid 479`). Bu halda bot stikeri
**avtomatik səssiz** göndərir və çata qısa izahat yazır — istifadəçi boş qalmır. Terminalda
`səsli stiker rədd olundu` sətri görünərsə, alıcının WhatsApp versiyasını yoxla.

## Yoxlanılan və yoxlanılmayan

`npm run check` bunları real olaraq yoxlayır: test videosunun çevrilməsi, WebP-nin 512×512 animasiyalı olması, EXIF blokunun varlığı, səsin mono 48 kHz Opus olması və protobuf-da `134 → 1 → 26 (stiker) → 26 (səs)` zəncirinin `deviceSentMessage` zərfində qalması.

Yoxlanılmayan: real telefona çatdırılma — bunun üçün canlı WhatsApp hesabı lazımdır, avtomatik test edilə bilməz. İlk sınaqda stikeri özünə göndər və səsin eşidildiyini yoxla.

## Vacib xəbərdarlıqlar

- Bu, **rəsmi olmayan** WhatsApp bağlantısıdır (Baileys). Meta bunu rəsmən dəstəkləmir; nadir hallarda hesab məhdudiyyəti riski var. Ən azı risk üçün botu ayrıca nömrədə işlətmək daha təhlükəsizdir.
- Alıcının WhatsApp versiyası səs stikerlərini dəstəkləməlidir (Android beta 2.26.47+, iOS 26.46.10+). Köhnə versiyada stiker görünür, amma səs ikonu/oxutma olmaya bilər.
- `auth/` qovluğunda cihaz açarları var — onu heç vaxt paylaşma və git-ə əlavə etmə.
- Proses dayananda bot da dayanır; telefon bağlı olsa da işləməyə davam edir.
