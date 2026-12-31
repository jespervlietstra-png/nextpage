param([string]$OutDir)
# Logo: a bookmark ribbon with a colon on it (a book marker plus a timecode's colon).
# White with a glow on the app's dark background. Run from the project folder:
#   powershell -ExecutionPolicy Bypass -File tools\make-icon.ps1 -OutDir public
Add-Type -AssemblyName System.Drawing

function New-Shapes([int]$S) {
  $u = { param($v) [single]($v * $S) }
  $left = 0.285; $right = 0.715; $top = 0.19; $bottom = 0.815; $notch = 0.665; $r = 0.085

  # Ribbon outline: rounded top corners, V-shaped notch at the bottom.
  $ribbon = New-Object System.Drawing.Drawing2D.GraphicsPath
  $ribbon.AddLine((& $u $left), (& $u $bottom), (& $u $left), (& $u ($top + $r)))
  $ribbon.AddArc((& $u $left), (& $u $top), (& $u (2 * $r)), (& $u (2 * $r)), 180, 90)
  $ribbon.AddArc((& $u ($right - 2 * $r)), (& $u $top), (& $u (2 * $r)), (& $u (2 * $r)), 270, 90)
  $ribbon.AddLine((& $u $right), (& $u ($top + $r)), (& $u $right), (& $u $bottom))
  $ribbon.AddLine((& $u $right), (& $u $bottom), (& $u 0.5), (& $u $notch))
  $ribbon.CloseFigure()

  # The colon.
  $dots = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 0.04
  foreach ($y in 0.345, 0.485) {
    $dots.AddEllipse((& $u (0.5 - $d)), (& $u ($y - $d)), (& $u (2 * $d)), (& $u (2 * $d)))
  }
  return $ribbon, $dots
}

foreach ($S in 192, 512) {
  $bmp = New-Object System.Drawing.Bitmap $S, $S
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::FromArgb(22, 21, 20))
  $ribbon, $dots = New-Shapes $S
  $stroke = 0.052 * $S

  # Glow: many faint, progressively narrower copies underneath.
  $faint = [System.Drawing.Color]::FromArgb(5, 255, 255, 255)
  for ($i = 22; $i -ge 1; $i--) {
    $extra = 0.0045 * $i * $S
    $pen = New-Object System.Drawing.Pen $faint, ([single]($stroke + $extra))
    $pen.LineJoin = 'Round'
    $g.DrawPath($pen, $ribbon); $pen.Dispose()
    $pen = New-Object System.Drawing.Pen $faint, ([single]$extra)
    $pen.LineJoin = 'Round'
    $g.DrawPath($pen, $dots); $pen.Dispose()
  }

  $white = [System.Drawing.Color]::White
  $pen = New-Object System.Drawing.Pen $white, ([single]$stroke)
  $pen.LineJoin = 'Round'
  $g.DrawPath($pen, $ribbon); $pen.Dispose()
  $brush = New-Object System.Drawing.SolidBrush $white
  $g.FillPath($brush, $dots); $brush.Dispose()

  $g.Dispose()
  $bmp.Save((Join-Path $OutDir "icon-$S.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
'done'
