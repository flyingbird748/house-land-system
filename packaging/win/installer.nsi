!include "MUI2.nsh"

Name "房产土地信息系统"
OutFile "..\dist\house-land-system-setup-1.3.0-x64.exe"
InstallDir "$LOCALAPPDATA\HouseLandSystem"
RequestExecutionLevel user
SetCompressor /SOLID lzma

VIProductVersion "1.3.0.0"
VIAddVersionKey "ProductName" "房产土地信息系统"
VIAddVersionKey "CompanyName" "house-land-system"
VIAddVersionKey "FileVersion" "1.3.0"
VIAddVersionKey "ProductVersion" "1.3.0"
VIAddVersionKey "FileDescription" "房产土地信息系统 安装程序"
VIAddVersionKey "LegalCopyright" "house-land-system"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Section "MainSection" SEC01
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  ; 排除历史上误生成的嵌套重复目录（app\server\server / app\web\web / app\tools\tools），
  ; 它们只是顶层源码的副本，含一个多余的 87MB node.exe，剔除可显著减小安装包。
  File /r /x "server\server" /x "web\web" /x "tools\tools" "stage\app\*"

  CreateDirectory "$SMPROGRAMS\房产土地信息系统"
  CreateShortCut "$SMPROGRAMS\房产土地信息系统\启动系统.lnk" "$INSTDIR\start.bat" "" "$INSTDIR\runtime\node.exe" 0
  CreateShortCut "$SMPROGRAMS\房产土地信息系统\停止系统.lnk" "$INSTDIR\stop.bat"
  CreateShortCut "$SMPROGRAMS\房产土地信息系统\使用说明.lnk" "$INSTDIR\README.txt"
  CreateShortCut "$DESKTOP\房产土地信息系统.lnk" "$INSTDIR\start.bat" "" "$INSTDIR\runtime\node.exe" 0

  WriteUninstaller "$INSTDIR\uninstall.exe"

  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem" "DisplayName" "房产土地信息系统"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem" "DisplayIcon" "$INSTDIR\runtime\node.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem" "Publisher" "house-land-system"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem" "DisplayVersion" "1.3.0"
SectionEnd

Section "Uninstall"
  ExecWait '"$INSTDIR\stop.bat" silent'
  RMDir /r "$INSTDIR"
  Delete "$DESKTOP\房产土地信息系统.lnk"
  RMDir /r "$SMPROGRAMS\房产土地信息系统"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem"
SectionEnd
