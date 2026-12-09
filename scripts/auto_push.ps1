$repo = "C:\Users\ATE088\Documents\daily-price-calc"
Set-Location $repo

$lock = Join-Path $repo ".git\index.lock"
if ((Test-Path $lock) -and ((Get-Item $lock).LastWriteTime -lt (Get-Date).AddMinutes(-5))) {
    Remove-Item $lock -Force -ErrorAction SilentlyContinue
}

$changes = git status --porcelain src/data/products.json scripts/urls.txt
if ($changes) {
    git add src/data/products.json scripts/urls.txt
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm"
    git commit -m "chore(data): auto-sync product updates ($ts)"
    git pull --rebase origin main
    git push origin main
}
