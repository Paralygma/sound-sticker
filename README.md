# Sound Sticker

WhatsApp-ın yeni **səsli stiker** (səslə oxunan animasiyalı stiker) formatı üçün brauzerdə işləyən studiya.

Video seç → kəs → üzərinə mətn yaz → səsini saxla → yüklə. Hər şey istifadəçinin brauzerində
işləyir, video heç bir serverə getmir.

## Nə çıxarır?

| Fayl | Format | Limit |
| --- | --- | --- |
| `sticker.webp` | animasiyalı WebP, 512×512 | ≤ 500 KB, ≤ 10 san |
| `sound.ogg` / `sound.m4a` | Ogg/Opus və ya AAC/M4A | ≤ 1 MB |
| `sound-sticker.mp4` | H.264 + AAC, kvadrat | paylaşmaq üçün klip |

WhatsApp səsli stikeri iki hissə kimi göndərir: WebP stiker + səs. Brauzer birbaşa WhatsApp-a
stiker göndərə bilmədiyi üçün sayt hər iki faylı hazır vəziyyətdə verir; onları WhatsApp-ın
«Stiker yarat» ekranında birləşdirmək və ya MP4 klipini video kimi göndərmək olar.

## Texniki qeydlər

- **Animasiyalı WebP** brauzerdə birbaşa kodlaşdırıla bilmir. `src/lib/webp.ts` kadrları
  `canvas.toBlob("image/webp")` ilə kodlayır, sonra VP8/VP8L bit axınlarını RIFF animasiya
  konteynerinə (VP8X + ANIM + ANMF) yığır.
- **Yalnız dəyişən sahə kodlanır** (`src/lib/frames.ts`): hər kadr əvvəlki ilə müqayisə olunur.
  Dəyişməyən kadr yalnız əvvəlki kadrın müddətini uzadır; dəyişən kadr isə bütöv 512×512 yerinə
  yalnız dəyişən düzbucaqlı (ANMF frame rect, "do not blend" bayrağı ilə) kimi kodlanır.
- **Kadrlar real vaxtda tutulur** (`src/lib/capture.ts`): hər kadr üçün ayrıca `seek` etmək yerinə
  video səssiz oxudulur və `requestVideoFrameCallback` ilə kadrlar yığılır. Kodlaşdırma növbəsi
  dolanda oxutma qısa müddət dayandırılır. `requestVideoFrameCallback` olmayanda və ya axın
  dayananda avtomatik `seek` üsuluna keçir.
- **Kodlaşdırma Web Worker-də** (`src/worker/sticker.worker.ts`, `OffscreenCanvas`) aparılır;
  əsas thread yalnız kadrları ötürür. Worker/OffscreenCanvas olmayan brauzerdə eyni məntiq əsas
  thread-də işləyir.
- **Ölçü uyğunlaşdırması**: keyfiyyət pilləsi cari ortalamaya görə proqnozlaşdırılan yekun həcmə
  əsasən aşağı/yuxarı dəyişir; həcm yenə 500 KB-ı aşırsa kadr tezliyi yarıya endirilir (ən azı 2 kadr).
- **Səs**: video elementi Web Audio qrafına qoşulur (`MediaElementAudioSourceNode`) və seçilmiş
  aralıq `MediaRecorder` ilə yazılır. Format brauzerin dəstəyindən asılıdır (Ogg/Opus → M4A → WebM).
- **Klip**: kadrlar yenidən 512×512 canvas-a çəkilir, `canvas.captureStream()` + səs treki
  `MediaRecorder`-a verilir (MP4 dəstəklənirsə MP4, əks halda WebM).

## İşə salmaq

```bash
npm install
npm run dev      # http://localhost:3000
npm run build    # tip yoxlaması + production build
npm test         # WebP muxer, kadr diff-i və büdcə alqoritmi testləri (node --test)
```

## Struktur

```
src/
  App.tsx          interfeys və axın
  styles.css       dizayn
  lib/render.ts    kadr kompozisiyası (cover crop + mətn)
  lib/webp.ts      animasiyalı WebP muxer (kadr düzbucaqlıları ilə)
  lib/frames.ts    kadr diff-i, keyfiyyət pillələri, həcm büdcəsi (təmiz funksiyalar)
  lib/sticker.ts   kadrları axın şəklində yığan assembler
  lib/capture.ts   real vaxtda və ya seek ilə kadr tutma
  lib/worker-encoder.ts  worker ilə kodlaşdırma (geri təzyiq ilə)
  worker/         OffscreenCanvas kodlaşdırıcısı
  lib/export.ts    orkestrasiya, səs/klip yazma
```

## Dəstək

Chrome, Edge, Firefox və Safari-nin müasir versiyaları. Kodek dəstəyi brauzerdən asılıdır —
səs faylının uzantısı hansı formatın yazıldığını göstərir.
