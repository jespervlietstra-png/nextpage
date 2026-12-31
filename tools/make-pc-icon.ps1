param([string]$Preview = '')
# The Windows program's icon: the same grey tile with the glowing bookmark as the
# Android icon (tools/make-android-icon.ps1), as a rounded tile with see-through
# corners, so Windows doesn't show a tile on a dark square.
# Writes build/icon.png (installer and .exe) and electron/icon.png (window and taskbar).
# Run from the project folder:
#   powershell -ExecutionPolicy Bypass -File tools\make-pc-icon.ps1
Add-Type -AssemblyName System.Drawing

$S = 512
$m = [single]($S * 0.01)    # the tile fills the icon, just clear of the edge
$T = [single]($S - 2 * $m)  # the tile
$fit = 1.15                 # the bookmark as big as the tile's rounded corners allow
$k = $T / 72.0 * $fit       # the Android layer's 72 visible units span the tile
$P = { param($u) [single]($S / 2 + ($u - 54) * $k) }

$bmp = New-Object System.Drawing.Bitmap $S, $S
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.Clear([System.Drawing.Color]::Transparent)

# The tile: rounded, grey, lighter at the top, with a faint light rim.
$r = [single]($T * 0.22)
$tile = New-Object System.Drawing.Drawing2D.GraphicsPath
$tile.AddArc($m, $m, 2 * $r, 2 * $r, 180, 90)
$tile.AddArc($m + $T - 2 * $r, $m, 2 * $r, 2 * $r, 270, 90)
$tile.AddArc($m + $T - 2 * $r, $m + $T - 2 * $r, 2 * $r, 2 * $r, 0, 90)
$tile.AddArc($m, $m + $T - 2 * $r, 2 * $r, 2 * $r, 90, 90)
$tile.CloseFigure()
$grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.PointF 0, $m), (New-Object System.Drawing.PointF 0, ($m + $T)), ([System.Drawing.Color]::FromArgb(0x3D, 0x3D, 0x3D)), ([System.Drawing.Color]::FromArgb(0x22, 0x22, 0x22))
$g.FillPath($grad, $tile)
$grad.Dispose()
$rim = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(70, 255, 255, 255)), ([single]($S / 256))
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
# Glow: many faint, progressively narrower copies underneath (kept inside the tile).
$g.SetClip($tile)
$faint = [System.Drawing.Color]::FromArgb(9, 255, 255, 255)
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

if ($Preview) {
  # On a light and a dark background, big and taskbar-sized.
  $out = New-Object System.Drawing.Bitmap 700, 300
  $pg = [System.Drawing.Graphics]::FromImage($out)
  $pg.InterpolationMode = 'HighQualityBicubic'
  $pg.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(240, 240, 240))), 0, 0, 350, 300)
  $pg.FillRectangle((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(32, 32, 32))), 350, 0, 350, 300)
  foreach ($x in 25, 375) {
    $pg.DrawImage($bmp, $x, 25, 200, 200)
    $pg.DrawImage($bmp, $x + 230, 100, 48, 48)
    $pg.DrawImage($bmp, $x + 240, 170, 24, 24)
  }
  $pg.Dispose()
  $out.Save($Preview, [System.Drawing.Imaging.ImageFormat]::Png)
  $out.Dispose()
} else {
  foreach ($path in 'build\icon.png', 'electron\icon.png') { $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png) }
}
$bmp.Dispose()
'done'

