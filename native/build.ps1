param([ValidateSet('build','test','check','clippy','fmt')][string]$Command='build')
$ErrorActionPreference='Stop'
$toolchain=Join-Path $env:USERPROFILE 'tools\llvm-mingw-20261202-ucrt-x86_64\bin'
if (!(Test-Path -LiteralPath "$toolchain\x86_64-w64-mingw32-clang.exe")) { throw "Install portable llvm-mingw UCRT x86_64 under $toolchain first." }
# Scope tool lookup to this process. Never change the machine/user PATH.
$previousPath=$env:PATH
try {
  $env:PATH="$toolchain;$previousPath"
  $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="$toolchain\x86_64-w64-mingw32-clang.exe"
  $env:AR_x86_64_pc_windows_gnu="$toolchain\llvm-ar.exe"
  # Rust ships compatible GCC runtime archives; use them with the portable LLVM linker.
  $env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUSTFLAGS='-C link-self-contained=yes'
  if($Command -eq 'fmt') {
    & "$env:USERPROFILE\.cargo\bin\cargo.exe" fmt --manifest-path "$PSScriptRoot\Cargo.toml"
  } else {
    & "$env:USERPROFILE\.cargo\bin\cargo.exe" $Command --locked --manifest-path "$PSScriptRoot\Cargo.toml"
  }
  if ($LASTEXITCODE -ne 0) { throw "cargo $Command failed ($LASTEXITCODE)" }
} finally { $env:PATH=$previousPath }
