; FumiGit NSIS 安装/卸载钩子：自动维护 Windows 资源管理器右键「用 FumiGit 打开」菜单（HKCU，无需管理员权限）

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\Directory\shell\FumiGit" "" "用 FumiGit 打开"
  WriteRegStr HKCU "Software\Classes\Directory\shell\FumiGit" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\FumiGit\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\FumiGit" "" "用 FumiGit 打开"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\FumiGit" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\FumiGit\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%V"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\shell\FumiGit"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\FumiGit"
!macroend
