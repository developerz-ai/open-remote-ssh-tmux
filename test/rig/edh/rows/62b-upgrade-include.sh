# edh: seconds=110
# Row 62b — row 62 for a host whose HostName comes from a `Host` block in a file included below a
# `Host` line, as with an `Include` appended to the end of ~/.ssh/config. The previous release did
# not read those: it named the sessions after the alias, which happens to resolve, while the
# version under test names them after the HostName. So it must recognise the old names and adopt
# the sessions. (A bare `HostName` in the included file was read, and names nothing anew.) Not taken back to the previous release: that does not know the
# names they have now.
cx "${EDH_PC}" sh -c 'mkdir -p ~/.ssh/config.d; printf "Host edh-upgrade\n  HostName edh-remote\n" > ~/.ssh/config.d/edh.conf; \
  sed -n "s/^edh-remote /edh-upgrade /p" ~/.ssh/known_hosts >> ~/.ssh/known_hosts; \
  cat >> ~/.ssh/config <<EOF
Host edh-upgrade
  User wedh
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
  Include config.d/edh.conf
EOF' || exit 1
UPGRADE_HOST=edh-upgrade
# shellcheck source=62-upgrade.sh
source "${edh_dir}/rows/62-upgrade.sh"
expect "updated: adopted under new names" '[[ -z "$(comm -12 <(echo "${names_before}") <(echo "${names_updated}"))" ]]'
expect "updated: the adoption is logged" '[[ $(log_count "${EDH_PC}" "adopted 2 session\(s\) from the previous naming scheme") -eq 1 ]]'
