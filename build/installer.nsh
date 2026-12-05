; ============================================================================
;  Waterbal — кастомный include NSIS-установщика (electron-builder)
;
;  Что делает:
;   1) пишет пошаговый таймстамп-лог установки в
;      $TEMP\waterbal-install.log и $APPDATA\Waterbal\install.log;
;   2) customCheckAppRunning — строго по имени процесса Waterbal.exe
;      (tasklist + find), завершает через taskkill /F /IM БЕЗ /T,
;      чтобы не убить дочерний установщик, запущенный самим приложением;
;   3) перед удалением старой версии вычищает остатки через robocopy /MIR
;      с временной пустой папкой (обходит ограничение MAX_PATH);
;   4) customUnInstallCheck — только логирует код возврата старого
;      деинсталлятора и НЕ прерывает установку модальным окном ошибки.
;   5) customInstall — при тихой установке (/S, так работает автообновление
;      из приложения) сам запускает установленный exe: electron-builder в
;      silent-режиме НЕ делает run after finish, поэтому окно программы
;      после обновления не открывалось. При обычной установке запуск
;      по-прежнему делает штатный NSIS (run after finish) — без дублей.
; ============================================================================

!include "LogicLib.nsh"
!include "FileFunc.nsh"

!define WB_APP_EXE "Waterbal.exe"
!define WB_TEMP_LOG "$TEMP\waterbal-install.log"
!define WB_APP_LOG "$APPDATA\Waterbal\install.log"

Var wbLogText
Var wbLogDay
Var wbLogMonth
Var wbLogYear
Var wbLogDow
Var wbLogHour
Var wbLogMinute
Var wbLogSecond
Var wbAttempt
!ifndef BUILD_UNINSTALLER
Var wbPurgeSource
!endif

; ----------------------------------------------------------------------------
;  Пошаговый лог с таймстампом.
;  ВНИМАНИЕ: макрос с параметром, поэтому синтаксис только
;  !insertmacro WB_LOG "текст"  (${WB_LOG} не раскрывается).
; ----------------------------------------------------------------------------
!macro WB_LOG _TEXT
  StrCpy $wbLogText "${_TEXT}"
  Push $0
  Push $1
  Push $2
  ; ${GetTime} "" "L" -> день, месяц, год, день недели, часы, минуты, секунды
  ${GetTime} "" "L" $wbLogDay $wbLogMonth $wbLogYear $wbLogDow $wbLogHour $wbLogMinute $wbLogSecond
  StrCpy $1 "[$wbLogYear-$wbLogMonth-$wbLogDay $wbLogHour:$wbLogMinute:$wbLogSecond] $wbLogText"
  CreateDirectory "$APPDATA\Waterbal"
  FileOpen $0 "${WB_TEMP_LOG}" a
  FileWrite $0 "$1$\r$\n"
  FileClose $0
  FileOpen $2 "${WB_APP_LOG}" a
  FileWrite $2 "$1$\r$\n"
  FileClose $2
  DetailPrint "$wbLogText"
  Pop $2
  Pop $1
  Pop $0
!macroend

; ----------------------------------------------------------------------------
;  Жёсткая, но безопасная остановка приложения.
;  Ищем ТОЛЬКО процесс Waterbal.exe (никакого поиска по заголовку окна —
;  иначе можно поймать окно самого установщика «Установка Waterbal»).
;
;  body вынесен в макрос: одно и то же нужно и в установщике, и в
;  деинсталляторе (там функция обязана называться un.*).
; ----------------------------------------------------------------------------
!macro WB_STOP_BODY
  !insertmacro WB_LOG "customCheckAppRunning: поиск процесса ${WB_APP_EXE}"
  StrCpy $wbAttempt 0

  wbCheckLoop:
    IntOp $wbAttempt $wbAttempt + 1
    nsExec::ExecToStack 'cmd.exe /c tasklist /NH /FI "IMAGENAME eq ${WB_APP_EXE}" | find /I "${WB_APP_EXE}"'
    Pop $0 ; код возврата find: 0 — процесс найден
    Pop $1 ; вывод tasklist
    StrCmp $0 "0" 0 wbAppNotRunning

    !insertmacro WB_LOG "процесс ${WB_APP_EXE} найден (попытка $wbAttempt) — завершаем taskkill /F /IM"
    ; /T намеренно НЕ используем: иначе умрёт дочерний установщик,
    ; который запустило само приложение
    nsExec::ExecToStack 'cmd.exe /c taskkill /F /IM ${WB_APP_EXE}'
    Pop $2
    Pop $3
    !insertmacro WB_LOG "taskkill код $2"
    Sleep 1000
    IntCmp $wbAttempt 3 wbAppStillRunning wbCheckLoop wbAppStillRunning

  wbAppNotRunning:
    !insertmacro WB_LOG "процесс ${WB_APP_EXE} не найден — установка продолжается"
    Goto wbAppCheckDone

  wbAppStillRunning:
    !insertmacro WB_LOG "ВНИМАНИЕ: ${WB_APP_EXE} всё ещё в памяти — установка продолжается"
  wbAppCheckDone:
!macroend

!ifndef BUILD_UNINSTALLER
Function wbStopRunningApp
  !insertmacro WB_STOP_BODY
FunctionEnd
!endif

!ifdef BUILD_UNINSTALLER
Function un.wbStopRunningApp
  !insertmacro WB_STOP_BODY
FunctionEnd
!endif

; ----------------------------------------------------------------------------
;  Очистка остатков старой версии перед её удалением.
;  robocopy /MIR из пустой временной папки умеет длинные пути (>260), где
;  обычные RMDir/Delete падают, и оставляет пустой каталог установки.
; ----------------------------------------------------------------------------
!ifndef BUILD_UNINSTALLER
Function wbPurgeOldInstallDir
  StrCmp $INSTDIR "" wbPurgeDone
  IfFileExists "$INSTDIR\*.*" 0 wbPurgeDone

  !insertmacro WB_LOG "очистка остатков старой версии в $INSTDIR (robocopy /MIR)"
  StrCpy $wbPurgeSource "$TEMP\waterbal-purge-empty"
  CreateDirectory "$wbPurgeSource"
  nsExec::ExecToStack 'robocopy "$wbPurgeSource" "$INSTDIR" /MIR /NFL /NDL /NJH /NJS /NC /NS /NP'
  Pop $0 ; коды 0..7 у robocopy — успех
  Pop $1
  !insertmacro WB_LOG "robocopy завершён с кодом $0"
  RMDir /r /REBOOTOK "$wbPurgeSource"
  RMDir /REBOOTOK "$INSTDIR"
  wbPurgeDone:
FunctionEnd
!endif

; ----------------------------------------------------------------------------
;  Хуки electron-builder
; ----------------------------------------------------------------------------
!macro preInit
  !insertmacro WB_LOG "=== Старт установщика Waterbal ==="
!macroend

!macro customInit
  !insertmacro WB_LOG "customInit: каталог установки $INSTDIR"
  Call wbPurgeOldInstallDir
!macroend

!macro customCheckAppRunning
  ; ВАЖНО: этот макрос вставляется и в скрипт деинсталлятора
  ; (uninstaller.nsh -> un.checkAppRunning), где Call требует префикс un.
  !ifdef BUILD_UNINSTALLER
    Call un.wbStopRunningApp
  !else
    Call wbStopRunningApp
  !endif
!macroend

; Старый деинсталлятор мог не запуститься (файл вычищен robocopy) —
; это НЕ ошибка установки: только пишем код в лог, без MessageBox.
!macro customUnInstallCheck
  !insertmacro WB_LOG "старый деинсталлятор вернул код $R0 — установка продолжается"
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro WB_LOG "старый деинсталлятор (HKCU) вернул код $R0 — установка продолжается"
!macroend

; ----------------------------------------------------------------------------
;  Автозапуск после установки.
;  Штатный NSIS запускает приложение только при НЕтихой установке
;  (RUN_AFTER_FINISH: ${ifNot} ${Silent}), либо при флаге --force-run.
;  Приложение обновляется само через "Waterbal-Setup.exe /S" (без
;  --force-run), поэтому окно после обновления не открывалось — запускаем
;  установленный exe вручную, но ТОЛЬКО в тихом режиме, чтобы при обычной
;  ручной установке не было двух запусков.
; ----------------------------------------------------------------------------
!macro customInstall
  !insertmacro WB_LOG "customInstall: файлы приложения распакованы в $INSTDIR"

  ${If} ${Silent}
    ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      !insertmacro WB_LOG "тихая установка: автозапуск $INSTDIR\${APP_EXECUTABLE_FILENAME}"
      Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
    ${Else}
      !insertmacro WB_LOG "ВНИМАНИЕ: $INSTDIR\${APP_EXECUTABLE_FILENAME} не найден — автозапуск пропущен"
    ${EndIf}
  ${Else}
    !insertmacro WB_LOG "обычная установка: автозапуск выполнит NSIS (run after finish)"
  ${EndIf}
!macroend
