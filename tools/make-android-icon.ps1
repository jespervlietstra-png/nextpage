param([string]$Res = 'android\app\src\main\res', [string]$Preview = '')
# The Android app's launcher icon, as layers: the phone cuts the background into its
# own icon shape (circle, rounded square…), so the icon's grey tile is that shape
# instead of a tile drawn inside it. This draws the front layer: the glowing
# bookmark from icon-source.svg, at the size it has on the tile there.
# The back layer is res\drawable\ic_launcher_background.xml, and the plain version
# for themed icons is res\drawable\ic_launcher_monochrome.xml (same shape).
# Run from the project folder:
#   powershell -ExecutionPolicy Bypass -File tools\make-android-icon.ps1
Add-Type -AssemblyName System.Drawing
# Keep in step with the scale in ic_launcher_monochrome.xml.
$script:Fit = 0.8

# The bookmark in the 108-unit layer (icon-source.svg's 340-unit tile scaled to the
# 72 units the phone shows of it, centred).
function New-Ribbon([single]$k) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $r = 6.35 * 2
  $p.AddArc([single](36.63 * $k), [single](30.49 * $k), [single]($r * $k), [single]($r * $k), 180, 90)
  $p.AddArc([single]((71.37 - $r) * $k), [single](30.49 * $k), [single]($r * $k), [single]($r * $k), 270, 90)
  $p.AddLine([single](71.37 * $k), [single](36.84 * $k), [single](71.37 * $k), [single](76.9 * $k))
  $p.AddLine([single](71.37 * $k), [single](76.9 * $k), [single](54 * $k), [single](67.77 * $k))
  $p.AddLine([single](54 * $k), [single](67.77 * $k), [single](36.63 * $k), [single](76.9 * $k))
  $p.CloseFigure()
  $dots = New-Object System.Drawing.Drawing2D.GraphicsPath
  foreach ($y in 42.35, 51.25) {
    $dots.AddEllipse([single]((54 - 2.54) * $k), [single](($y - 2.54) * $k), [single](5.08 * $k), [single](5.08 * $k))
  }
  return $p, $dots
}

function New-Layer([int]$S) {
  $k = $S / 108.0
  $bmp = New-Object System.Drawing.Bitmap $S, $S
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  $ribbon, $dots = New-Ribbon $k
  # A little smaller than on the square tile, so its corners stay clear of a round icon's edge.
  $fit = New-Object System.Drawing.Drawing2D.Matrix
  $fit.Translate([single](54 * $k), [single](54 * $k))
  $fit.Scale([single]$script:Fit, [single]$script:Fit)
  $fit.Translate([single](-54 * $k), [single](-54 * $k))
  $ribbon.Transform($fit); $dots.Transform($fit); $fit.Dispose()
  $stroke = 2.54 * $k * $script:Fit
  # Glow: many faint, progressively narrower copies underneath.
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
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), ([single]$stroke)
  $pen.LineJoin = 'Round'
  $g.DrawPath($pen, $ribbon); $pen.Dispose()
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
  $g.FillPath($brush, $dots); $brush.Dispose()
  $g.Dispose()
  return $bmp
}

foreach ($d in @(@('mdpi', 108), @('hdpi', 162), @('xhdpi', 216), @('xxhdpi', 324), @('xxxhdpi', 432))) {
  $dir = Join-Path $Res "mipmap-$($d[0])"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $bmp = New-Layer $d[1]
  $bmp.Save((Join-Path $dir 'ic_launcher_foreground.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

# Optional: how it looks on a phone, cut into a circle and a rounded square.
if ($Preview) {
  $S = 432
  $out = New-Object System.Drawing.Bitmap ($S * 2 + 60), ($S + 40)
  $g = [System.Drawing.Graphics]::FromImage($out)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::FromArgb(60, 90, 120))
  $front = New-Layer $S
  foreach ($n in 0, 1) {
    $x = 20 + $n * ($S + 20)
    $shape = New-Object System.Drawing.Drawing2D.GraphicsPath
    $m = $S / 108.0 * 18 # the phone shows the middle 72 of 108 units
    $w = $S - 2 * $m
    if ($n -eq 0) { $shape.AddEllipse([single]($x + $m), [single](20 + $m), [single]$w, [single]$w) }
    else {
      $c = $w * 0.3
      $shape.AddArc([single]($x + $m), [single](20 + $m), [single]$c, [single]$c, 180, 90)
      $shape.AddArc([single]($x + $m + $w - $c), [single](20 + $m), [single]$c, [single]$c, 270, 90)
      $shape.AddArc([single]($x + $m + $w - $c), [single](20 + $m + $w - $c), [single]$c, [single]$c, 0, 90)
      $shape.AddArc([single]($x + $m), [single](20 + $m + $w - $c), [single]$c, [single]$c, 90, 90)
      $shape.CloseFigure()
    }
    $g.SetClip($shape)
    $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.PointF $x, 20), (New-Object System.Drawing.PointF $x, (20 + $S)), ([System.Drawing.Color]::FromArgb(0x3D, 0x3D, 0x3D)), ([System.Drawing.Color]::FromArgb(0x22, 0x22, 0x22))
    $g.FillRectangle($grad, $x, 20, $S, $S); $grad.Dispose()
    $g.DrawImage($front, $x, 20, $S, $S)
    $g.ResetClip()
  }
  $front.Dispose(); $g.Dispose()
  $out.Save($Preview, [System.Drawing.Imaging.ImageFormat]::Png); $out.Dispose()
}
'done'
