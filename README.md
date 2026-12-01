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
- **Ölçü uyğunlaşdırması**: bir neçə kadr üzərində keyfiyyət ölçülür, sonra bütün animasiya bir
  keçiddə kodlanır. 500 KB-a sığmayanda kadr tezliyi avtomatik azaldılır.
- **Səs**: video elementi Web Audio qrafına qoşulur (`MediaElementAudioSourceNode`) və seçilmiş
  aralıq `MediaRecorder` ilə yazılır. Format brauzerin dəstəyindən asılıdır (Ogg/Opus → M4A → WebM).
- **Klip**: kadrlar yenidən 512×512 canvas-a çəkilir, `canvas.captureStream()` + səs treki
  `MediaRecorder`-a verilir (MP4 dəstəklənirsə MP4, əks halda WebM).

## İşə salmaq

```bash
npm install
npm run dev      # http://localhost:3000
npm run build    # tip yoxlaması + production build
```

## Struktur

```
src/
  App.tsx          interfeys və axın
  styles.css       dizayn
  lib/render.ts    kadr kompozisiyası (cover crop + mətn)
  lib/webp.ts      animasiyalı WebP muxer
  lib/export.ts    kadr tutma, ölçü uyğunlaşdırma, səs/klip yazma
```

## Dəstək

Chrome, Edge, Firefox və Safari-nin müasir versiyaları. Kodek dəstəyi brauzerdən asılıdır —
səs faylının uzantısı hansı formatın yazıldığını göstərir.
