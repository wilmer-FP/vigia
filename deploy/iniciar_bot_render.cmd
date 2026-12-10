@echo off
cd /d "%~dp0.."
if not exist .env.render (
  echo Falta .env.render. Configura primero las credenciales privadas del analizador.
  pause
  exit /b 1
)
echo No ejecutar si ya existe otra instancia del bot o del analizador.
start "GeoAlertaBot - Analizador local" cmd /k .venv\Scripts\python.exe -m vigia.photo.worker --env-file .env.render
.venv\Scripts\python.exe -m vigia.bot.telegram_bot
