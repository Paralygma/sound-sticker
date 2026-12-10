# Sound Sticker bot

Kiçik, özünə məxsus WhatsApp köməkçisi: çatda bir videoya `.ssticker` yazanda həmin videonu **əsl səsli stikerə** çevirib həmin çata göndərir.

## Niyə bot lazımdır

WhatsApp-da səs stikeri bir fayl deyil: stiker WebP-si ilə audio ayrı-ayrı yüklənir və **mesajın içində** (`Message.audioStickerMessage` → `stickerMessage.audioMessage`) bir-birinə bağlanır. Brauzerdən bunu göndərmək üçün rəsmi API yoxdur, ona görə də stiker yalnız WhatsApp-ın öz redaktorundan və ya bağlanmış cihazdan (bu bot kimi) göndərilə bilər. Bot məhz bu bağlanmış cihaz rolunu oynayır — telefonun əsas cihaz olaraq qalır.

## Nə edir

1. Çatda video + caption `.ssticker` (və ya özünə yazdığın çata istənilən video) gəlir.
2. Videodan 512×512 kvadrat animasiyalı WebP (≤ 495 KB, EXIF stiker metadatası ilə) və ayrıca Ogg/Opus mono 48 kbps səs (≤ 10 saniyə) hazırlanır. Bot videonu default olaraq qısaltmır — 10 saniyəyə qədər tam saxlayır.
3. İkisi `audioStickerMessage` zərfi ilə göndərilir — alıcı stikerdəki səs ikonuna toxunanda eşidir.

## Keyfiyyət və uzunluq

WhatsApp limiti: 512×512 animasiyalı WebP, 495 KB-a qədər, 10 saniyəyə qədər. 495 KB / 10 saniyə ≈ **400 kbit/s**. Bu, videonun istədiyi həcmdən 4-10 dəfə azdır, ona görə 10 saniyəlik stiker **həmişə** detal itirir — hansı ki onu kəsib 3 saniyə etməklə də həll olunmur.

Bot 10 saniyəni **saxlayır** və itkini elə paylayır ki, sərt piksellər (16×16 bloklar) görünməsin:

1. Əvvəlcə **kadr sürəti** seçilir: 15 fps-dən aşağı düşür, çətin videoda 12 və ya 10-a enir (`FPS_CEILING=15`).
2. Sonra keyfiyyət elə seçilir ki, fayl 495 KB-a yaxın olsun — artıq bayt qalmır.
3. Kadr sürəti hədəfə sığmırsa, bot əvvəlcə videonu **bir az yumşaldır** (`gblur`). Yumşaltma keyfiyyəti qaldırır, ona görə eyni büdcədə bloklar yox olur.
4. Yalnız ondan sonra kadr sürəti sərhədin altına (5-3 fps) düşür, ən sonda video `MIN_SECONDS`-ə qədər qısaldılır.

Ölçülmüş nəticələr (10 saniyə, 512×512, ≤495 KB):

| Video | Nəticə |
| --- | --- |
| 720p süni test videosu (30 fps mənbə) | 10.0 s · **15 fps** · q18 · yumşaltma 1.3 · **489 KB** |
| 1080p səs-küylü test videosu (ən pis hal) | 10.0 s · **12 fps** · q18 · yumşaltma 1.3 · **475 KB** · səs 89 KB |
| 3 saniyəlik test videosu | 3.0 s · 15 fps · q76 · **330 KB** |

Büdcənin necə paylandığı (eyni 10 saniyəlik süni 720p video, 495 KB, SSIM = mənbə ilə oxşarlıq, 1.0 = eyni):

| Variant | Nəticə |
| --- | --- |
| 12 fps, yumşaltmasız | q16 · SSIM **0.932** |
| 12 fps, yumşaltma 0.8 | q26 · SSIM **0.936** |
| 12 fps, yumşaltma 1.3 | q37 · SSIM **0.937** |
| **15 fps, yumşaltma 1.3** | q18 · SSIM **0.926** |
| 20 fps, yumşaltma 2.8 | q20 · SSIM **0.907** |
| 24 fps, yumşaltma 4.0 | q19 · SSIM **0.890** |

15 fps 12 fps-ə görə 25% çox kadr verir və cəmi ~1% oxşarlıq itirir — ona görə default hədd 15-dir. 20 fps-dən yuxarı təsvir sürətlə yumşalır.

Sınanıb rədd edilən variantlar: `-preset photo` (~0.1% kiçik fayl, keyfiyyət eyni), `-cr_threshold` (fayl 4% kiçilir, amma kadrları korlayır), `img2webp -m 6` (4% kiçik fayl, amma 25 dəfə yavaş və Termux-da ayrı paket tələb edir).

Səs 48 kbps mono Opus-dur (10 saniyə üçün ~55-90 KB) və 495 KB büdcəsindən ayrı sayılır.

Nə üçün belə: ölçmə göstərdi ki, 10 saniyəlik 512×512 video keyfiyyət 25-də yumşaltma olmadan ~1.7 MB tutur. Ona görə 495 KB-da ya kadr azalır, ya detal azalır, ya da video qısalır. Bot ilk ikisini seçir.

Tənzimləmə:

- Daha kəskin, amma daha qısa stiker: `.env`-də `MIN_SECONDS=6` yaz — bot 10 saniyəyə görə mübarizə etməyəcək.
- Daha axıcı hərəkət: `FPS_CEILING`-i qaldır (məs. 20) — təsvir yumşalacaq.
- Daha kəskin tək kadr: `FPS_CEILING=12` yaz — hərəkət bir az kəsiləcək.
- Daha az yumşaltma: `QUALITY_FLOOR`-u aşağı sal (məs. 10) — bloklar qayıdır.
- Hər şeydən əvvəl keyfiyyət: 4-6 saniyəlik videolar göndər; onlar 2-3 dəfə kəskin görünür.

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
pkg install -y nodejs git ffmpeg
git clone https://github.com/Paralygma/sound-sticker.git
cd sound-sticker/bot
npm install
cp .env.example .env
```

`.env` faylına sistem FFmpeg-ini yaz (Termux paketində `libwebp_anim` və `libopus` var):

```
FFMPEG_PATH=/data/data/com.termux/files/usr/bin/ffmpeg
FFPROBE_PATH=/data/data/com.termux/files/usr/bin/ffprobe
```

Sonra botu işə sal:

```bash
termux-wake-lock      # telefon yuxuya gedəndə prosesi saxlayır
npm run doctor        # hər şey hazırdırmı
npm start
```

**Yeniləmə** (yeni kod gələndə):

```bash
cd ~/sound-sticker
git pull origin main
cd bot
npm install
npm start
```

`npm start`-ı bağlasan bot da dayanır. Terminalı bağlayanda işləməyə davam etməsini istəsən `tmux` işlət:

```bash
pkg install -y tmux
tmux new -s sticker     # içində: cd ~/sound-sticker/bot && npm start
# Ctrl+B, sonra D → tmux-dan çıxır, bot işləyir
tmux attach -t sticker  # geri qayıtmaq üçün
```

Log-u fayla yazmaq üçün: `npm start 2>&1 | tee -a ~/sticker.log`.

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

Hər mesaj ID-si yalnız bir dəfə emal olunur, tarix sinxronizasiyasından (`append`) gələn köhnə videolar isə emal edilmir — ona görə qoşulma zamanı köhnə videolar yenidən stikerə çevrilmir.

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
