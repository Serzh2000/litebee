!macro customCheckAppRunning
  Push $R0
  Push $R1
  litebee_wait_for_exit:
    # Give Electron up to five seconds to finish shutting down on its own.
    StrCpy $R1 20
    ${Do}
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
      ${If} $R0 != 0
      ${OrIf} $R1 == 0
        ${ExitDo}
      ${EndIf}
      IntOp $R1 $R1 - 1
      Sleep 250
    ${Loop}
    ${nsProcess::Unload}
    # 603 means no matching process. Any other result leaves the files alone.
    ${If} $R0 != 603
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY litebee_wait_for_exit
      SetErrorLevel 1
      Quit
    ${EndIf}
  Pop $R1
  Pop $R0
!macroend
