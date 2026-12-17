# Panduan Chain Sisa Full Game

Dokumen ini untuk menjalankan chain terjemahan **setelah chain enam scope saat ini selesai**.
Snapshot angka: **2026-12-17 ~09:50 WIB**.

## 1. Ringkasan

Chain yang sedang berjalan sekarang menangani:

- `quest_side`
- `open_world_gig`
- `media_broadcast`
- `dialogue_voiceset`
- `open_world_scene`
- `quest_minor`

Setelah keenam scope itu selesai, sisa full game (base + Phantom Liberty/EP1) yang belum diterjemahkan:

| Scope | Slot sisa | Paket (batch 3) | Estimasi review |
|---|---:|---:|---:|
| `quest_main` | 1.232 | 17 | 32 |
| `quest_ep1_overlay` | 4.104 | 1.369 | 325 |
| `onscreen_active` | 43.579 | 13.617 | 422 |
| `open_world_vendor` | 2.323 | 847 | 462 |
| `open_world_activity` | 517 | 171 | 76 |
| `unknown` | 3.246 | 1.082 | 318 |
| **Total** | **55.001** | **17.103** | **1.635** |

Angka di atas berasal dari dry-run:

- `slot sisa = sourceSlotsEvaluated - skippedAlreadyPatched`
- paket dihitung dengan `--max-entries 3`
- estimasi review berasal dari `estimatedReviewQueue` dry-run

## 2. Asumsi

1. **Full game = base + Phantom Liberty (EP1).**
2. Semua kategori di tabel termasuk `unknown`; `onscreen_active` mencakup sisa base dan EP1.
3. Angka adalah snapshot. Jalankan dry-run ulang setelah chain saat ini selesai untuk memastikan.
4. Chain ini hanya menghasilkan patch/terjemahan. **Human review, import keputusan, dan assembly belum termasuk.**
5. Scope pada chain saat ini dan chain sisa ini saling lepas, sehingga progres chain saat ini tidak mengubah angka sisa di atas.
6. Urutan default: `quest_main` → `quest_ep1_overlay` → `onscreen_active` → `open_world_vendor` → `open_world_activity` → `unknown`.
   Urutan bisa diubah lewat parameter `-Scopes`.

## 3. Prasyarat

Jalankan di PowerShell (atau terminal Herdr yang memakai PowerShell).

```powershell
cd C:\dev\Cyberpunk-ID-Localization

# Cek API key
if ($env:TOKENPORTAL_API_KEY) { 'KEY SET' } else { 'KEY MISSING' }

# Pastikan tidak ada runner node yang macet
Get-Process node -ErrorAction SilentlyContinue

# Cek lock
if (Test-Path work\translation\run.lock) { 'LOCK PRESENT' } else { 'NO LOCK' }
```

Kalau `TOKENPORTAL_API_KEY` belum ada, set di shell tersebut (jangan ditulis ke chat/commit):

```powershell
$env:TOKENPORTAL_API_KEY = 'tp_...'
```

Agar tidak hilang saat terminal restart:

```powershell
setx TOKENPORTAL_API_KEY "tp_..."
```

`setx` berlaku untuk terminal baru, bukan shell yang sedang aktif.

## 4. Menjalankan chain sisa full game

### Opsi A — launcher (paling disarankan)

Launcher ini memakai default scope sisa full game dan batch 3/recovery 1.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File .\work\scripts\run-remaining-chain.ps1 `
  -Model mercury-3 `
  -FallbackModel deepseek-v4-flash-unli `
  -SwitchBackMinutes 15 `
  -WaitForOtherChain
```

`-WaitForOtherChain` membuat chain ini menunggu chain yang sedang berjalan selesai, lalu mulai otomatis.
Jika ingin langsung mulai (setelah yakin tidak ada chain lain), hilangkan `-WaitForOtherChain`.

### Opsi B — chain utama dengan scope eksplisit

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File .\work\scripts\run-translation-chain.ps1 `
  -Model mercury-3 `
  -FallbackModel deepseek-v4-flash-unli `
  -SwitchBackMinutes 15 `
  -WaitForOtherChain `
  -Scopes 'quest_main,quest_ep1_overlay,onscreen_active,open_world_vendor,open_world_activity,unknown'
```

### Opsi C — background/detached

Set `$env:TOKENPORTAL_API_KEY` dulu di PowerShell yang sama, lalu:

```powershell
Start-Process powershell.exe -ArgumentList @(
  '-NoProfile','-ExecutionPolicy','Bypass',
  '-File','C:\dev\Cyberpunk-ID-Localization\work\scripts\run-remaining-chain.ps1',
  '-Model','mercury-3',
  '-FallbackModel','deepseek-v4-flash-unli',
  '-SwitchBackMinutes','15',
  '-WaitForOtherChain'
) -WindowStyle Hidden
```

`Start-Process` mewarisi environment dari shell induk.

## 5. Memantau

```powershell
Get-Content work\reports\translation\translation-chain.log -Tail 30
```

Perpindahan model:

```powershell
Select-String -Path work\reports\translation\translation-chain.log `
  -Pattern 'attempt health|switching back|attempt failure: switching'
```

Cek proses chain:

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -like '*run-*chain.ps1*' } |
  Select-Object ProcessId,CommandLine
```

Log memakai file yang sama dengan chain sebelumnya; chain antrean akan menambahkan baris setelah chain lama selesai.

## 6. Menghentikan dan melanjutkan

Stop manual:

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.Name -like 'powershell*' -and $_.CommandLine -like '*run-*chain.ps1*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
```

Lalu cek `Get-Process node`; hapus `work\translation\run.lock` **hanya jika** tidak ada proses node.

Chain selalu memakai `--resume --skip-already-patched`, jadi menjalankan ulang akan melanjutkan dari patch/checkpoint yang sudah ada.

## 7. Estimasi waktu

Snapshot throughput chain saat ini:

- 475 paket/jam secara keseluruhan.
- 422 paket/jam pada 20 chunk terakhir.
- Estimasi konservatif: ~350 paket/jam saat gateway melambat.

Untuk 17.103 paket sisa:

- 422–475 paket/jam → **36–41 jam**.
- Konservatif 350 paket/jam → **~49 jam**.

Chain sisa ini akan mulai setelah chain saat ini selesai (perkiraan chain saat ini selesai sekitar 18 Desember pagi). Dengan demikian sisa full game diperkirakan selesai sekitar **19 Desember malam–20 Desember dini hari**, atau lebih lambat jika gateway sering 5xx.

Guard TokenPortal saat snapshot: **≈251,9M**; cukup untuk sisa ini. Estimasi dry-run konservatif hanya ~7,4M token input+output, sedangkan pemakaian aktual Mercury bisa lebih tinggi; tetap jauh di bawah guard.

## 8. Refresh angka sebelum dijalankan

Setelah chain saat ini selesai, dry-run ulang per scope:

```powershell
node scripts/run-translation-pipeline.mjs --dry-run `
  --provider=tokenportal --model=mercury-3 `
  --category onscreen_active --max-entries 3 --max-packages 20000 `
  --skip-already-patched
```

Ganti `onscreen_active` dengan scope lain sesuai tabel. Ringkas dengan:

```powershell
node work/tmp/summarize-dry.mjs work/tmp/<file>.json <scope>
```

(script `summarize-dry.mjs` ada di `work/tmp`; boleh dibuat ulang jika sudah dibersihkan).
