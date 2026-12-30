#!/usr/bin/env bash
# Abre o app sozinho quando o Codespace é aberto (.vscode/tasks.json): instala
# ou atualiza a versão oficial já compilada, baixa os dados, salva o progresso
# no GitHub a cada 10 minutos e deixa o app rodando neste terminal. Ctrl+C
# fecha e salva.
#
# Roda a versão oficial (só o servidor de dentro do .deb), não o código deste
# repo: abre em segundos, usa uns 300 MB de memória e 245 MB de disco. O
# `npm run dev` passa de 2,4 GB de memória, derruba o app numa máquina de 8 GB
# e exige mais de 2 GB de node_modules.
#
# O Codespace só conta como "em uso" com digitação, mouse ou texto no terminal.
# Por isso o app fica num terminal visível e cada salvamento com algo novo
# escreve uma linha: a aula mantém o Codespace ligado, e uma aba esquecida não.
#
# Uso: bash .devcontainer/start.sh             (tudo)
#      bash .devcontainer/start.sh --install   (só instala o app; post-create.sh)
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${LH_DATA_DIR:-/workspaces/learnharness-data}"
SAVE_SECONDS="${LH_SAVE_SECONDS:-600}"
RUN_DIR="${TMPDIR:-/tmp}"
PORT="${LH_PORT:-3000}"
# Em /workspaces, sobrevive a um Rebuild.
APP_HOME="${LH_APP_HOME:-/workspaces/.lh/app}"
RELEASES="${LH_RELEASES_URL:-https://github.com/amosblomqvist/learnharness/releases}"
export GIT_TERMINAL_PROMPT=0 GIT_PAGER=cat # nunca parar esperando o teclado
cd "$ROOT" || exit 1

say() { printf '[learnharness] %s\n' "$*"; }

# ─── Versão oficial ────────────────────────────────────────────────────────
# Cada versão fica em $APP_HOME/<versão>. VERSION é a escolhida para rodar.
VERSION=""
installed() { [ -f "$APP_HOME/$1/server.js" ]; }
newest_installed() { for d in "$APP_HOME"/[0-9]*/server.js; do [ -f "$d" ] && basename "$(dirname "$d")"; done | sort -V | tail -n 1; }

install_version() { # versão, arquivo, sha512
	local deb new
	deb="$(mktemp "$RUN_DIR/learnharness-XXXXXX.deb")" || return 1
	new="$(mktemp -d "$APP_HOME/.novo-XXXXXX")" || { rm -f "$deb"; return 1; }
	say "Baixando a versão $1 (uns 150 MB)..."
	if curl -fsSL --retry 2 --max-time 600 -o "$deb" "$RELEASES/download/v$1/$2" \
		&& { [ "$(openssl dgst -sha512 -binary "$deb" | base64 -w0)" = "$3" ] || { say "O arquivo baixado não confere com o oficial."; false; }; } \
		&& dpkg-deb --fsys-tarfile "$deb" | tar -x -C "$new" --strip-components=6 ./opt/LearnHarness/resources/server/standalone \
		&& [ -f "$new/server.js" ] && chmod 755 "$new" && mv -T "$new" "$APP_HOME/$1"; then
		rm -f "$deb"
		return 0
	fi
	rm -rf "$deb" "$new"
	return 1
}

# Usa a mais nova; sem internet ou se ela falhar, a que já estiver instalada.
ensure_app() {
	local manifest latest="" file="" sum="" current
	mkdir -p "$APP_HOME" || return 1
	current="$(newest_installed)"
	if manifest="$(curl -fsSL --max-time 20 "$RELEASES/latest/download/latest-linux.yml")"; then
		latest="$(awk '$1=="version:"{print $2; exit}' <<< "$manifest")"
		read -r file sum < <(awk -v end="-$(dpkg --print-architecture).deb" '$1=="-"&&$2=="url:"{f=$3} $1=="sha512:"&&substr(f,length(f)-length(end)+1)==end{print f,$2; exit}' <<< "$manifest")
	fi
	# Vêm da internet e viram caminho de arquivo: só o formato esperado passa.
	[[ "$latest" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$file" =~ ^[A-Za-z0-9._-]+$ && -n "$sum" ]] || latest=""
	if [ -z "$latest" ]; then
		[ -n "$current" ] && say "Não deu para procurar atualizações agora; sigo com a versão $current."
	elif installed "$latest" || install_version "$latest" "$file" "$sum"; then
		current="$latest"
	elif [ -n "$current" ]; then
		say "A atualização para $latest falhou; sigo com a versão $current."
	fi
	# Uma versão que não abriu da última vez cede lugar à anterior.
	if [ -n "$current" ] && [ "$(cat "$APP_HOME/nao-abriu" 2>/dev/null)" = "$current" ]; then
		local other
		other="$(for d in "$APP_HOME"/[0-9]*/server.js; do [ -f "$d" ] && basename "$(dirname "$d")"; done | grep -vxF "$current" | sort -V | tail -n 1)"
		[ -n "$other" ] && { say "A versão $current não abriu da última vez; uso a $other."; current="$other"; }
	fi
	VERSION="$current"
	[ -n "$VERSION" ]
}

# post-create.sh já segura a trava de instalação quando chama --install.
if [ "${1:-}" = "--install" ]; then ensure_app; exit $?; fi

if [ "${CODESPACES:-}" != "true" ]; then
	say "Fora do Codespaces: nada a fazer."
	exit 0
fi

# ─── Uma instância só ──────────────────────────────────────────────────────
exec 8> "$RUN_DIR/learnharness-app.lock"
if ! flock -n 8 || (exec 3<> "/dev/tcp/localhost/$PORT") 2>/dev/null; then
	say "O app já está rodando em outro terminal ou janela (porta $PORT)."
	exit 0
fi

# ─── Espera a criação do Codespace terminar ────────────────────────────────
# O editor abre antes de o post-create.sh acabar. Ele pega a trava antes de
# clonar os dados: se o clone já apareceu, basta esperar a trava.
[ -d "$DATA_DIR/.git" ] || say "Aguardando a criação do Codespace terminar..."
until [ -d "$DATA_DIR/.git" ]; do sleep 2; done
exec 9> "$RUN_DIR/learnharness-setup.lock"
flock -n 9 || { say "Aguardando a instalação inicial terminar..."; flock 9; }
ensure_app || { say "A instalação do app falhou. Tente de novo: bash .devcontainer/start.sh"; exit 1; }
# As questões de código (plugin Coding questions) rodam em Python, e a imagem
# pode trazer só o python3-minimal, sem parte da biblioteca padrão.
if ! python3 -c 'import dataclasses, decimal, json, unittest' 2>/dev/null; then
	say "Instalando o Python para as questões de código..."
	{ sudo -n apt-get update -qq && sudo -n apt-get install -y -qq python3; } > /dev/null 2>&1 < /dev/null \
		|| say "Não deu para instalar o Python agora; o resto do app funciona normalmente."
fi
exec 9>&-

# ─── Dados ─────────────────────────────────────────────────────────────────
data_git() { timeout 120 git -C "$DATA_DIR" "$@"; }

# Só commit e push: nunca mescla nem reescreve arquivos com o app aberto.
save_quietly() {
	data_git add -A || return 1
	data_git diff --cached --quiet || data_git commit -q -m "backup: codespace $(date '+%Y-%m-%d %H:%M')" || return 1
	[ "$(data_git rev-parse HEAD)" = "$(data_git rev-parse '@{u}')" ] || data_git push -q
}

# Uma linha a cada salvamento com algo novo (mantém o Codespace ligado durante o
# estudo) e uma quando começa a falhar; sem novidade, silêncio, para o Codespace
# poder desligar sozinho.
save_loop() {
	local failing=0 stop=0 out before
	trap 'stop=1' TERM # termina o salvamento em curso antes de sair
	while [ $stop = 0 ] && sleep "$SAVE_SECONDS"; do
		before="$(data_git rev-parse '@{u}' 2>&1)"
		if out="$(save_quietly 2>&1)"; then
			[ "$before" = "$(data_git rev-parse '@{u}' 2>&1)" ] || say "$(date +%H:%M) Progresso salvo no GitHub."
			failing=0
		elif [ $failing = 0 ]; then
			failing=1
			say "$(date +%H:%M) Não consegui salvar no GitHub; sigo tentando. Seu progresso está no disco do Codespace."
			printf '%s\n' "$out" | grep -vE '^(hint:|$)' | tail -n 3
		fi
	done
}

final_save() {
	# Janela fechada: sem terminal, escrever falha e abortaria o salvamento.
	say "Salvando o progresso no GitHub..." 2>/dev/null || exec > /dev/null 2>&1
	if timeout 180 bash "$ROOT/.devcontainer/sync-data.sh" < /dev/null; then return 0; fi
	# Conflito com algo salvo em outro lugar: desfaz a mesclagem pela metade
	# para não deixar marcas de conflito dentro dos chats.
	if [ -d "$DATA_DIR/.git/rebase-merge" ] || [ -d "$DATA_DIR/.git/rebase-apply" ]; then
		data_git rebase --abort
		say "Há mudanças no GitHub, feitas em outro lugar, que conflitam com as daqui. Nada foi perdido: seu progresso está num commit local, mas NÃO foi para o GitHub. Peça ao Claude para juntar as duas versões."
		return 1
	fi
	say "NÃO foi salvo no GitHub. Tente de novo: bash .devcontainer/sync-data.sh"
	return 1
}

data_git pull --ff-only -q || say "Não deu para baixar os dados do GitHub agora; sigo com os deste Codespace."

# ─── App ───────────────────────────────────────────────────────────────────
APP_DIR="$APP_HOME/$VERSION"

# Quando a página responde, a versão está aprovada e as antigas saem do disco.
when_ready() {
	local d
	for _ in $(seq 1 120); do
		if curl -fsS -o /dev/null --max-time 5 "http://localhost:$PORT/" 2> /dev/null; then
			touch "$APP_DIR/.abriu"
			say "Pronto (versão $VERSION). Abra a porta $PORT na aba Portas. Salvo a cada $((SAVE_SECONDS / 60)) min; Ctrl+C fecha e salva."
			timeout 10 node "$ROOT/.devcontainer/review-due.mjs" "$DATA_DIR" 2> /dev/null | while IFS= read -r d; do say "$d"; done
			[ "$(newest_installed)" = "$VERSION" ] || return 0
			rm -f "$APP_HOME/nao-abriu"
			for d in "$APP_HOME"/[0-9]*/ "$APP_HOME"/.novo-*/; do
				[ -d "$d" ] && [ "$d" != "$APP_DIR/" ] && rm -rf "$d"
			done
			return 0
		fi
		sleep 0.5
	done
}

save_loop 8>&- 2>/dev/null &
SAVER=$!
rm -f "$APP_DIR/.abriu"
# O app roda num grupo de processos próprio, para que Ctrl+C e janela fechada
# encerrem todos os seus processos e o salvamento final venha depois. As chaves
# ficam na raiz do projeto, como no `npm run dev`, e não dentro da versão.
set -m
(cd "$APP_DIR" && exec env NODE_ENV=production HOSTNAME=localhost PORT="$PORT" LH_DATA_DIR="$DATA_DIR" LH_AUTH_FILE="${LH_AUTH_FILE:-$ROOT/auth.json}" node server.js) < /dev/null &
APP=$!
set +m
when_ready 8>&- 2>/dev/null &
READY=$!
SIGNAL=TERM STOPPED=0 GUARD=""
stop_app() {
	STOPPED=1
	kill -s "$SIGNAL" -- "-$APP" 2>/dev/null
	SIGNAL=KILL # o segundo Ctrl+C força; sem ele, força sozinho em 8 s
	[ -n "$GUARD" ] || { (sleep 8; kill -KILL -- "-$APP") 8>&- > /dev/null 2>&1 & GUARD=$!; }
}
trap stop_app INT TERM HUP
while :; do
	wait "$APP" 2>/dev/null
	STATUS=$?
	kill -0 "$APP" 2>/dev/null || break
done
trap '' INT TERM HUP # daqui em diante, nada interrompe o salvamento
kill -TERM -- "-$APP" 2>/dev/null
for p in $GUARD $READY; do pkill -P "$p" 2>/dev/null; kill "$p" 2>/dev/null; done
kill -TERM "$SAVER" 2>/dev/null
pkill -x -P "$SAVER" sleep 2>/dev/null
wait "$SAVER" 2>/dev/null
if [ $STOPPED = 0 ]; then
	say "O app parou sozinho (código $STATUS)."
	[ -f "$APP_DIR/.abriu" ] || printf '%s\n' "$VERSION" > "$APP_HOME/nao-abriu"
fi
final_save
say "App fechado. Para abrir de novo: bash .devcontainer/start.sh"
exit $STATUS
