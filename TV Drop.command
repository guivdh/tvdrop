#!/bin/zsh
# TV Drop - double-click to start the Mac server.
# Opens a Terminal window with the server's log. Close the window (or press Ctrl+C) to stop it.

cd "${0:A:h}" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

pause_and_exit() {
  echo
  read -k1 "?Appuie sur une touche pour fermer cette fenêtre." 2>/dev/null
  exit "$1"
}

if ! command -v node >/dev/null; then
  echo "Node.js est introuvable. Installe-le avec : brew install node"
  pause_and_exit 1
fi

PORT=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('tvdrop.config.json','utf8')).port||8765)}catch(e){console.log(8765)}")

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  if curl -s -m 2 "http://127.0.0.1:$PORT/api/ping" | grep -q '"ok":true'; then
    echo "TV Drop tourne déjà sur le port $PORT. Rien à faire."
  else
    echo "Le port $PORT est déjà pris par un autre programme."
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN
  fi
  pause_and_exit 0
fi

if ! command -v ffmpeg >/dev/null; then
  echo "Note : ffmpeg est absent. Pistes audio, sous-titres intégrés et vérification de synchro désactivés."
  echo "       Pour les activer : brew install ffmpeg"
  echo
fi

if [[ ! -d node_modules ]] && grep -q '"dependencies"' package.json 2>/dev/null; then
  echo "Installation des dépendances (une seule fois)…"
  npm install --no-fund --no-audit || pause_and_exit 1
  echo
fi

printf '\e]0;TV Drop\a'   # window title
echo "TV Drop démarre. Ferme cette fenêtre pour l'arrêter."
echo
node pc-server.js
pause_and_exit $?
