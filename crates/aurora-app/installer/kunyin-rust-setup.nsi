; ==============================================================================
; KUNYIN Neo (Pure Rust Native) Windows NSIS Installer Script
; Zero WebView / Zero Electron / 100% Pure Rust Architecture
; ==============================================================================

Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"

; General Definitions
!define PRODUCT_NAME "坤音 Neo Rust 预览版"
!define PRODUCT_EXE "kunyin-rust.exe"
!define PRODUCT_PROGID "KunyinNeoRust.Audio"
!define PRODUCT_PUBLISHER "Kunyin Team"
!define PRODUCT_WEB_SITE "https://github.com/Combineqw/kunyin-neo"
!define PRODUCT_DIR_REGKEY "Software\Microsoft\Windows\CurrentVersion\App Paths\${PRODUCT_EXE}"
!define PRODUCT_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\KunyinNeoRust"
!define PRODUCT_UNINST_ROOT_KEY "HKCU"

Name "${PRODUCT_NAME} ${PRODUCT_VERSION}"
OutFile "${OUTPUT_EXE}"
InstallDir "$LOCALAPPDATA\Programs\KunyinNeoRust"
InstallDirRegKey ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_DIR_REGKEY}" ""
ShowInstDetails show
ShowUnInstDetails show
RequestExecutionLevel user

; MUI Interface Configuration
!define MUI_ABORTWARNING
!define MUI_ICON "${NSISDIR}\Contrib\Graphics\Icons\modern-install.ico"
!define MUI_UNICON "${NSISDIR}\Contrib\Graphics\Icons\modern-uninstall.ico"

; Installer Pages
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 ${PRODUCT_NAME}"
!insertmacro MUI_PAGE_FINISH

; Uninstaller Pages
!insertmacro MUI_UNPAGE_WELCOME
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

; Languages
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; Installation Section
Section "MainSection" SEC01
  SetOutPath "$INSTDIR"
  SetOverwrite on

  ; Main pure Rust executable
  File "/oname=${PRODUCT_EXE}" "${APP_EXE}"

  ; Create Shortcuts
  CreateDirectory "$SMPROGRAMS\${PRODUCT_NAME}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_EXE}"
  CreateShortcut "$SMPROGRAMS\${PRODUCT_NAME}\卸载.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_EXE}"

  ; Write Uninstaller
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Register in Add/Remove Programs
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_DIR_REGKEY}" "" "$INSTDIR\${PRODUCT_EXE}"
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}" "UninstallString" "$INSTDIR\Uninstall.exe"
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXE}"
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}" "URLInfoAbout" "${PRODUCT_WEB_SITE}"
  WriteRegStr ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"

  ; Register Audio File Associations (.mp3, .flac, .wav, .m4a, .ogg)
  WriteRegStr HKCU "Software\Classes\${PRODUCT_PROGID}\shell\open\command" "" '"$INSTDIR\${PRODUCT_EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\.mp3\OpenWithProgids" "${PRODUCT_PROGID}" ""
  WriteRegStr HKCU "Software\Classes\.flac\OpenWithProgids" "${PRODUCT_PROGID}" ""
  WriteRegStr HKCU "Software\Classes\.wav\OpenWithProgids" "${PRODUCT_PROGID}" ""
  WriteRegStr HKCU "Software\Classes\.m4a\OpenWithProgids" "${PRODUCT_PROGID}" ""
  WriteRegStr HKCU "Software\Classes\.ogg\OpenWithProgids" "${PRODUCT_PROGID}" ""
SectionEnd

; Uninstallation Section
Section Uninstall
  ; Remove File Associations
  DeleteRegValue HKCU "Software\Classes\.mp3\OpenWithProgids" "${PRODUCT_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.flac\OpenWithProgids" "${PRODUCT_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.wav\OpenWithProgids" "${PRODUCT_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.m4a\OpenWithProgids" "${PRODUCT_PROGID}"
  DeleteRegValue HKCU "Software\Classes\.ogg\OpenWithProgids" "${PRODUCT_PROGID}"
  DeleteRegKey HKCU "Software\Classes\${PRODUCT_PROGID}"

  ; Remove Shortcuts
  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\卸载.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT_NAME}"

  ; Remove Files and Directory
  Delete "$INSTDIR\${PRODUCT_EXE}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  ; Remove Registry Keys
  DeleteRegKey ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_UNINST_KEY}"
  DeleteRegKey ${PRODUCT_UNINST_ROOT_KEY} "${PRODUCT_DIR_REGKEY}"

  SetAutoClose true
SectionEnd
