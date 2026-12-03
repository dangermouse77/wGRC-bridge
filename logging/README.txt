sudo apt install logrotate

test configuration with 
logrotate -d -s ~/relayer/logrotate.state ~/relayer/logrotate.conf

force rotation with
logrotate -v -f -s ~/relayer/logrotate.state ~/relayer/logrotate.conf

in crontab 
crontab -e add
0 3 * * * /usr/sbin/logrotate -s "$HOME/relayer/logrotate.state" "$HOME/relayer/logrotate.conf"

