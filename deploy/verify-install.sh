#!/bin/sh
# Checks an installed systemd deployment. It changes nothing and prints check names and outcomes only.
#
#   On the installed host, as root:       sh deploy/verify-install.sh [--state-dir DIR]
#   From a machine that must not reach    sh deploy/verify-install.sh --outside HOST CONSOLE_PORT BROKER_PORT
#   the service ports:
#
# Exit 0 when every check passes, 1 when one fails, 2 on wrong use. A tool that fails or says nothing is a failure.
# It does not open files in the state directory. From the units' settings it takes the two ports and the broker's
# state directory path, and nothing else.
# Not covered: sockets held by a systemd socket unit, UDP and Unix sockets, and any firewall.
# The units' settings may hold secrets. They pass through variables here, so tracing stays off even under sh -x.
set +x
set +v
set +a
set -u
set -f
bad=0
broker=openpassword-broker.service
console=openpassword-web.service
newline='
'

pass() { printf 'ok    %s\n' "$1"; }
fail() {
	printf 'FAIL  %s\n' "$1"
	bad=1
}
number() {
	case $1 in
	'' | *[!0-9]*) return 1 ;;
	esac
	[ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

# curl without the caller's configuration file or proxies, so that it measures from this machine.
direct() { curl -q --noproxy '*' "$@"; }
nonzero() {
	case $1 in
	*[1-9]*) return 0 ;;
	esac
	return 1
}

outside() {
	host=$1
	if body=$(direct -sS --fail --max-time 15 "https://$host/api/health"); then
		case $body in
		*'"status":"ok"'*) pass "HTTPS health is ok" ;;
		*)
			fail "HTTPS answers without the health result"
			return
			;;
		esac
	else
		fail "HTTPS health does not answer, so the ports cannot be judged from here"
		return
	fi
	for port in "$2" "$3"; do
		times=$(direct -s -o /dev/null --connect-timeout 5 --max-time 10 \
			-w '%{time_namelookup} %{time_connect}' "http://$host:$port/")
		code=$?
		looked=${times%% *}
		connected=${times##* }
		# A connection that opened means reachable, whatever happened afterwards.
		if nonzero "$connected"; then
			fail "port $port is reachable from here"
		elif [ "$code" = 7 ]; then
			pass "port $port refuses or is unreachable from here"
		elif [ "$code" = 28 ] && nonzero "$looked"; then
			pass "port $port does not accept a connection from here"
		else
			fail "port $port could not be checked (curl exit $code)"
		fi
	done
}

# Sets broker_port from the broker unit's own settings. Other settings are dropped unprinted.
find_broker_port() {
	broker_port=4141
	if ! settings=$(systemctl show "$broker" --property=Environment --value); then return 1; fi
	for word in $settings; do
		case $word in
		OPENPASSWORD_PORT=*) broker_port=${word#OPENPASSWORD_PORT=} ;;
		esac
	done
	settings='' word=''
	number "$broker_port"
}

find_console_port() {
	console_port=''
	if ! command_line=$(systemctl show "$console" --property=ExecStart --value); then return 1; fi
	previous=''
	for word in $command_line; do
		case $previous in
		-p | --port) console_port=$word ;;
		esac
		previous=$word
	done
	number "$console_port"
}

loopback() {
	case $1 in
	127.* | '[::1]':* | '[::ffff:127.'*) return 0 ;;
	esac
	return 1
}

# Reads the broker unit's own OPENPASSWORD_HOME into unit_home. unit_settled says whether that is what the broker
# gets: an environment file can replace it and UnsetEnvironment can remove it. Fails when the setting is named in a
# list that cannot be split on spaces with certainty (quotes, escapes, or a value with spaces).
find_unit_home() {
	unit_home=''
	unit_settled=yes
	removed=no
	if ! files=$(systemctl show "$broker" --property=EnvironmentFiles --value); then return 1; fi
	if ! unset_names=$(systemctl show "$broker" --property=UnsetEnvironment --value); then return 1; fi
	if [ -n "$files" ]; then unit_settled=no; fi
	# The bare name removes the setting whatever its value. Any other form that mentions it cannot be judged here.
	for word in $unset_names; do
		case $word in
		OPENPASSWORD_HOME) removed=yes ;;
		*OPENPASSWORD_HOME*) return 1 ;;
		esac
	done
	if ! settings=$(systemctl show "$broker" --property=Environment --value); then return 1; fi
	clear=yes
	case $settings in
	*\"* | *\'* | *\\*) clear=no ;;
	esac
	for word in $settings; do
		case $word in
		OPENPASSWORD_HOME=*) unit_home=${word#OPENPASSWORD_HOME=} ;;
		*=*) ;;
		*) clear=no ;;
		esac
	done
	if [ "$clear" = no ]; then
		unit_home=''
		unit_settled=no
		case $settings in
		*OPENPASSWORD_HOME*)
			settings='' word=''
			return 1
			;;
		esac
	fi
	# A removed value is not what the broker gets, so nothing is compared with it.
	if [ "$removed" = yes ]; then
		unit_home=''
		unit_settled=no
	fi
	settings='' word=''
}

# Sets state_dir. A path given by the caller must agree with the unit's, and is required when the unit settles none.
find_state_dir() {
	state_dir=''
	if ! find_unit_home; then return 1; fi
	if [ -n "$1" ]; then
		if [ -n "$unit_home" ] && [ "$unit_home" != "$1" ]; then return 1; fi
		state_dir=$1
	elif [ "$unit_settled" = yes ]; then
		state_dir=$unit_home
	fi
	case $state_dir in
	/*) return 0 ;;
	esac
	return 1
}

# Every TCP listener owned by either unit must be on loopback, and each unit must listen on its configured port.
listeners() {
	if ! table=$(ss -H -l -t -n -p); then
		fail "listeners: ss failed"
		return
	fi
	if [ -z "$table" ]; then
		fail "listeners: ss reported nothing"
		return
	fi
	seen_broker=no
	seen_console=no
	open=0
	old_ifs=$IFS
	IFS=$newline
	for line in $table; do
		IFS=$old_ifs
		# State, two queue counts, local address, peer address, then the owners.
		set -- $line
		address=$4
		rest=$line
		while :; do
			case $rest in
			*pid=*) ;;
			*) break ;;
			esac
			rest=${rest#*pid=}
			pid=${rest%%[!0-9]*}
			if ! unit=$(ps -o unit= -p "$pid"); then
				fail "listeners: could not tell which unit owns a socket"
				continue
			fi
			set -- $unit
			unit=${1-}
			case $unit in
			"$broker") port=$broker_port ;;
			"$console") port=$console_port ;;
			*) continue ;;
			esac
			if ! loopback "$address"; then
				fail "$unit listens beyond loopback on $address"
				open=1
			fi
			if [ "${address##*:}" = "$port" ]; then
				case $unit in
				"$broker") seen_broker=yes ;;
				*) seen_console=yes ;;
				esac
			fi
		done
		IFS=$newline
	done
	IFS=$old_ifs
	if [ "$seen_broker" = yes ]; then pass "broker listens on its port"; else fail "broker is not listening on port $broker_port"; fi
	if [ "$seen_console" = yes ]; then pass "console listens on its port"; else fail "console is not listening on port $console_port"; fi
	if [ "$open" = 0 ] && [ "$seen_broker$seen_console" = yesyes ]; then pass "both units listen on loopback only"; fi
}

health() {
	if body=$(direct -sS --fail --max-time 10 "$2"); then
		case $body in
		*'"status":"ok"'*) pass "$1 health is ok" ;;
		*) fail "$1 health is not ok" ;;
		esac
	else
		fail "$1 health does not answer"
	fi
}

inside() {
	if ! user=$(id -u); then user=unknown; fi
	if [ "$user" != 0 ]; then
		fail "run as root: socket owners and the state directory cannot be read otherwise"
		return
	fi
	for unit in "$broker" "$console"; do
		if systemctl is-active --quiet "$unit"; then pass "$unit is active"; else fail "$unit is not active"; fi
	done
	ports=yes
	if ! find_broker_port; then
		fail "broker port could not be read from the unit"
		ports=no
	fi
	if ! find_console_port; then
		fail "console port could not be read from the unit"
		ports=no
	fi
	if [ "$ports" = yes ]; then
		listeners
		health broker "http://127.0.0.1:$broker_port/health"
		health console "http://127.0.0.1:$console_port/api/health"
	fi
	# Only the directory's own type and mode are read.
	if ! find_state_dir "$1"; then
		fail "state directory could not be settled from the broker unit; check --state-dir"
	elif found=$(stat -L -c '%a %F' "$state_dir"); then
		case $found in
		?00' directory') pass "state directory is closed to group and others" ;;
		*' directory') fail "state directory mode ${found%% *} lets group or others in" ;;
		*) fail "state directory path is not a directory" ;;
		esac
	else
		fail "state directory mode could not be read"
	fi
}

case ${1-} in
'')
	inside ''
	;;
--state-dir)
	if [ "$#" != 2 ] || [ -z "$2" ]; then
		echo 'usage: verify-install.sh --state-dir DIR' >&2
		exit 2
	fi
	inside "$2"
	;;
--outside)
	if [ "$#" != 4 ] || ! number "$3" || ! number "$4"; then
		echo 'usage: verify-install.sh --outside HOST CONSOLE_PORT BROKER_PORT' >&2
		exit 2
	fi
	case $2 in
	'' | -* | *[!A-Za-z0-9.-]*)
		echo 'verify-install.sh: HOST must be a host name or IPv4 address' >&2
		exit 2
		;;
	esac
	outside "$2" "$3" "$4"
	;;
*)
	echo 'usage: verify-install.sh [--state-dir DIR | --outside HOST CONSOLE_PORT BROKER_PORT]' >&2
	exit 2
	;;
esac
exit "$bad"
