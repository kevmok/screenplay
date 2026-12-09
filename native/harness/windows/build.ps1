param([string]$OutputDirectory="$env:USERPROFILE\screenplay-native-test\native-spike")
$ErrorActionPreference='Stop'
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$framework='C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
& "$framework\csc.exe" /nologo /target:exe "/out:$OutputDirectory\MonitorFixture.exe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll "/reference:$framework\WPF\UIAutomationClient.dll" "/reference:$framework\WPF\UIAutomationProvider.dll" "/reference:$framework\WPF\UIAutomationTypes.dll" "/reference:$framework\WPF\WindowsBase.dll" "$PSScriptRoot\MonitorFixture.cs"
if($LASTEXITCODE -ne 0){throw 'Monitor/fixture compilation failed'}
