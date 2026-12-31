param([string]$OutDir = 'pink-icon')
# The pink version of the app icon: the same rounded tile and glowing bookmark as
# tools/make-pc-icon.ps1, but on a pink tile with a white bookmark. It does NOT replace
# the normal icon; everything goes into its own folder ($OutDir):
#   nextpage-pink-512.png, -256.png, -192.png, -48.png and nextpage-pink.ico
# Run from the project folder:
#   powershell -ExecutionPolicy Bypass -File tools\make-pink-icon.ps1
Add-Type -AssemblyName System.Drawing

function New-PinkIcon([int]$S) {
  $m = [single]($S * 0.01)    # the tile fills the icon, just clear of the edge
  $T = [single]($S - 2 * $m)  # the tile
  $fit = 1.15                 # the bookmark as big as the tile's rounded corners allow
  $k = $T / 72.0 * $fit
  $P = { param($u) [single]($S / 2 + ($u - 54) * $k) }

  $bmp = New-Object System.Drawing.Bitmap $S, $S
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)

  # The tile: rounded, soft pink at the top to a deeper rose at the bottom, white rim.
  $r = [single]($T * 0.22)
  $tile = New-Object System.Drawing.Drawing2D.GraphicsPath
  $tile.AddArc($m, $m, 2 * $r, 2 * $r, 180, 90)
  $tile.AddArc($m + $T - 2 * $r, $m, 2 * $r, 2 * $r, 270, 90)
  $tile.AddArc($m + $T - 2 * $r, $m + $T - 2 * $r, 2 * $r, 2 * $r, 0, 90)
  $tile.AddArc($m, $m + $T - 2 * $r, 2 * $r, 2 * $r, 90, 90)
  $tile.CloseFigure()
  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.PointF 0, $m), (New-Object System.Drawing.PointF 0, ($m + $T)), ([System.Drawing.Color]::FromArgb(0xFF, 0xA8, 0xCF)), ([System.Drawing.Color]::FromArgb(0xEE, 0x5F, 0x9F))
  $g.FillPath($grad, $tile)
  $grad.Dispose()
  # A soft white sheen over the top half, like the app's glass.
  $g.SetClip($tile)
  $sheen = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.PointF 0, $m), (New-Object System.Drawing.PointF 0, ($m + $T * 0.6)), ([System.Drawing.Color]::FromArgb(70, 255, 255, 255)), ([System.Drawing.Color]::FromArgb(0, 255, 255, 255))
  $g.FillRectangle($sheen, $m, $m, $T, [single]($T * 0.6) - 1)
  $sheen.Dispose()
  $g.ResetClip()
  $rim = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(150, 255, 255, 255)), ([single][Math]::Max(1, $S / 256))
  $g.DrawPath($rim, $tile)
  $rim.Dispose()

  # The bookmark with its colon, in the Android icon's coordinates.
  $ribbon = New-Object System.Drawing.Drawing2D.GraphicsPath
  $rr = 6.35 * 2
  $ribbon.AddArc((& $P 36.63), (& $P 30.49), [single]($rr * $k), [single]($rr * $k), 180, 90)
  $ribbon.AddArc((& $P (71.37 - $rr)), (& $P 30.49), [single]($rr * $k), [single]($rr * $k), 270, 90)
  $ribbon.AddLine((& $P 71.37), (& $P 36.84), (& $P 71.37), (& $P 76.9))
  $ribbon.AddLine((& $P 71.37), (& $P 76.9), (& $P 54), (& $P 67.77))
  $ribbon.AddLine((& $P 54), (& $P 67.77), (& $P 36.63), (& $P 76.9))
  $ribbon.CloseFigure()
  $dots = New-Object System.Drawing.Drawing2D.GraphicsPath
  foreach ($y in 42.35, 51.25) {
    $dots.AddEllipse((& $P (54 - 2.54)), (& $P ($y - 2.54)), [single](5.08 * $k), [single](5.08 * $k))
  }
  $stroke = 2.54 * $k
  # White glow: many faint, progressively narrower copies underneath (inside the tile).
  $g.SetClip($tile)
  $faint = [System.Drawing.Color]::FromArgb(14, 255, 255, 255)
  for ($i = 16; $i -ge 1; $i--) {
    $extra = 0.32 * $i * $k
    $pen = New-Object System.Drawing.Pen $faint, ([single]($stroke + $extra))
    $pen.LineJoin = 'Round'
    $g.DrawPath($pen, $ribbon); $pen.Dispose()
    $pen = New-Object System.Drawing.Pen $faint, ([single]$extra)
    $pen.LineJoin = 'Round'
    $g.DrawPath($pen, $dots); $pen.Dispose()
  }
  $g.ResetClip()
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), ([single]$stroke)
  $pen.LineJoin = 'Round'
  $g.DrawPath($pen, $ribbon); $pen.Dispose()
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
  $g.FillPath($brush, $dots); $brush.Dispose()
  $g.Dispose()
  return $bmp
}

New-Item -ItemType Directory -Force $OutDir | Out-Null
$pngs = @{}
foreach ($S in 512, 256, 192, 48, 32, 16) {
  $bmp = New-PinkIcon $S
  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs[$S] = $ms.ToArray()
  if ($S -in 512, 256, 192, 48) { $bmp.Save((Join-Path $OutDir "nextpage-pink-$S.png"), [System.Drawing.Imaging.ImageFormat]::Png) }
  $bmp.Dispose()
}

# A Windows .ico holding the 256/48/32/16 sizes as PNGs.
$sizes = 256, 48, 32, 16
$ico = New-Object System.IO.MemoryStream
$w = New-Object System.IO.BinaryWriter $ico
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
foreach ($S in $sizes) {
  $d = if ($S -ge 256) { 0 } else { $S }
  $w.Write([byte]$d); $w.Write([byte]$d); $w.Write([byte]0); $w.Write([byte]0)
  $w.Write([uint16]1); $w.Write([uint16]32)
  $w.Write([uint32]$pngs[$S].Length); $w.Write([uint32]$offset)
  $offset += $pngs[$S].Length
}
foreach ($S in $sizes) { $w.Write($pngs[$S]) }
$w.Flush()
[System.IO.File]::WriteAllBytes((Join-Path (Resolve-Path $OutDir) 'nextpage-pink.ico'), $ico.ToArray())
'done'
