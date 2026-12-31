# PowerShell plus PSScriptAnalyzer (MIT): its compatibility profiles are the list of commands,
# parameters and .NET types that exist on real Windows Servers. Used offline by check_windows.py.
#   docker build -t kf-faultlab:powershell -f powershell.Dockerfile .
FROM mcr.microsoft.com/powershell@sha256:810c4f1e0c9d23022c3ec18c50a6205ee4b60766f1739d329b2948df1fd7d5b0
SHELL ["pwsh", "-NoProfile", "-Command", "$ErrorActionPreference='Stop';"]
# 1.23.0 because 1.25.0 needs PowerShell 7.4.6 and this base image has 7.4.2.
# Version and SHA-512 are pinned (hash published by the PowerShell Gallery); a changed package fails the build.
RUN $v='1.23.0'; $sha='HWWmDmjaQA23+piI7Go+6DP/BmafEqxA4G+c5mJOn2PEpPBr0b97rWr5nwnyNMdOEAtuhLMBDH43lYlh+xF46Q=='; \
    Invoke-WebRequest "https://www.powershellgallery.com/api/v2/package/PSScriptAnalyzer/$v" -OutFile /tmp/p.zip; \
    $h=[Convert]::ToBase64String([Security.Cryptography.SHA512]::HashData([IO.File]::ReadAllBytes('/tmp/p.zip'))); \
    if($h -cne $sha){ throw "PSScriptAnalyzer $v has an unexpected hash: $h" }; \
    Expand-Archive /tmp/p.zip "/opt/microsoft/powershell/7/Modules/PSScriptAnalyzer/$v"; Remove-Item /tmp/p.zip; \
    Import-Module PSScriptAnalyzer -RequiredVersion $v
