!include "MUI2.nsh"
!include "LogicLib.nsh"

Name "房产土地信息系统"
OutFile "..\dist\house-land-system-setup-1.4.13-x64.exe"
InstallDir "$LOCALAPPDATA\HouseLandSystem"
RequestExecutionLevel user
SetCompressor /SOLID lzma

VIProductVersion "1.4.13.0"
VIAddVersionKey "ProductName" "房产土地信息系统"
VIAddVersionKey "CompanyName" "house-land-system"
VIAddVersionKey "FileVersion" "1.4.13"
VIAddVersionKey "ProductVersion" "1.4.13"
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

  ; ---- 预装 Microsoft Visual C++ 2015-2022 运行库 ----
  ; 内置的 MySQL 8.0.28 (Windows 版) 依赖 Universal C Runtime (UCRT)。
  ; Windows 10/11 自带；Windows 7 默认没有，会导致 mysqld 启动失败。
  ; 因此把运行库随安装包静默安装，保证 Windows 7 也能直接跑。
  ; (注: 之前内置的 MariaDB 10.11 因服务端绑定了 Win8+ 的
  ;  SetProcessInformation API，无法在 Win7 运行，故改用 MySQL 8.0.28。)
  InitPluginsDir
  File "/oname=$PLUGINSDIR\vc_redist.x64.exe" "vc_redist.x64.exe"
  DetailPrint "正在安装运行库 (Visual C++ 2015-2022)..."
  ExecWait '"$PLUGINSDIR\vc_redist.x64.exe" /install /quiet /norestart' $R0
  ; 0=成功 3010=需重启 1638/5100=已安装 1639=已安装更新版本，均视为正常
  ${If} $R0 <> 0
  ${AndIf} $R0 <> 3010
  ${AndIf} $R0 <> 1638
  ${AndIf} $R0 <> 1639
  ${AndIf} $R0 <> 5100
    MessageBox MB_OK|MB_ICONEXCLAMATION "未能自动安装 Visual C++ 运行库（错误码 $R0）。$\n如系统启动后仍报错，请手动安装 vc_redist.x64.exe（随本安装包，或到 aka.ms/vs/16/release/vc_redist.x64.exe 下载），再重跑启动脚本。"
  ${EndIf}

  ; 排除历史上误生成的嵌套重复目录（app\server\server / app\web\web / app\tools\tools），
  ; 它们只是顶层源码的副本，含一个多余的 87MB node.exe，剔除可显著减小安装包。
  File /r /x "server\server" /x "web\web" /x "tools\tools" /x "server\node.exe" /x "server\server.js.bak" "stage\app\*"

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
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem" "DisplayVersion" "1.4.13"
SectionEnd

Section "Uninstall"
  ExecWait '"$INSTDIR\stop.bat" silent'
  RMDir /r "$INSTDIR"
  Delete "$DESKTOP\房产土地信息系统.lnk"
  RMDir /r "$SMPROGRAMS\房产土地信息系统"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\HouseLandSystem"
SectionEnd
