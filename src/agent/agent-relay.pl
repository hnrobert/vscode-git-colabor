use strict; use warnings;
use IO::Socket::UNIX;
use IO::Select;

# git-colabor agent relay (Windows only).
#
# Git for Windows' ssh — the ssh every `git` there runs — is an MSYS program: it can only reach an
# agent over a unix socket, and it cannot open the named pipe of the Windows ssh-agent service,
# where the keys were loaded. This MSYS process, run with Git's own perl, owns the unix socket ssh
# CAN reach and carries every connection to the extension host over this process's stdin/stdout;
# the host speaks to the agent itself.
#
# Channel to the host, both ways: frames of `id:u32be, length:u32be, payload`. The id is the
# client socket's fileno; a length of 0xffffffff means "that connection is closed".
#
# Prints RELAY-READY on stderr once the socket is served, RELAY-SHARED when another relay
# already serves it (and exits). Exits when the host closes this process's stdin.
#
# usage: agent-relay.pl <unix socket path>

my ($sock_path) = @ARGV;
die "usage: agent-relay.pl <socket>\n" unless $sock_path;
my $pid_file = "$sock_path.pid";

# another relay already serving this socket? nothing to do
if (-e $sock_path && IO::Socket::UNIX->new(Peer => $sock_path, Type => SOCK_STREAM)) {
  print STDERR "RELAY-SHARED\n";
  exit 0;
}
unlink $sock_path, $pid_file;
my $srv = IO::Socket::UNIX->new(Local => $sock_path, Listen => 16, Type => SOCK_STREAM)
  or die "listen $sock_path: $!";
chmod 0600, $sock_path;    # only this user's processes may use the agent through it
if (open(my $p, '>', $pid_file)) {
  # the Windows pid, which is what the extension host can check for liveness ($$ is MSYS-internal)
  my $winpid = $$;
  if (open(my $w, '<', "/proc/$$/winpid")) { chomp($winpid = <$w> // $$); close $w; }
  print $p "$winpid\n";
  close $p;
}
$SIG{TERM} = $SIG{INT} = sub { unlink $sock_path, $pid_file; exit 0 };
print STDERR "RELAY-READY\n";

my %clients;    # fileno => socket
my $in = '';    # read from the host, not yet a whole frame

sub write_all {
  my ($fh, $data) = @_;
  my $off = 0;
  while ($off < length $data) {
    my $w = syswrite($fh, substr($data, $off));
    return 0 unless defined $w && $w > 0;
    $off += $w;
  }
  return 1;
}
sub frame { return pack('N2', $_[0], length $_[1]) . $_[1]; }
sub forget {
  my ($c) = @_;
  my $id = fileno($c);
  delete $clients{$id};
  close $c;
  write_all(\*STDOUT, pack('N2', $id, 0xFFFFFFFF)) or exit 1;
}

my $srvno = fileno($srv);
LOOP: while (1) {
  my $rsel = IO::Select->new($srv, \*STDIN, values %clients);
  my @ready = $rsel->can_read;
  last unless @ready;
  for my $fh (@ready) {
    my $fno = fileno($fh);
    if ($fno == $srvno) {
      my $c = $srv->accept or next;
      $clients{fileno($c)} = $c;
    } elsif ($fno == fileno(\*STDIN)) {
      my $n = sysread(\*STDIN, my $buf, 65536);
      last LOOP unless defined $n && $n > 0;    # the extension host is gone
      $in .= $buf;
      while (length($in) >= 8) {
        my ($id, $len) = unpack('N2', $in);
        my $closed = $len == 0xFFFFFFFF;
        last unless $closed || $len <= 1 << 22;
        my $size = $closed ? 8 : 8 + $len;
        last if length($in) < $size;
        my $payload = $closed ? '' : substr($in, 8, $len);
        substr($in, 0, $size) = '';
        my $c = $clients{$id} or next;
        if ($closed) { delete $clients{$id}; close $c; }
        else { forget($c) unless write_all($c, $payload); }
      }
    } else {
      my $n = sysread($fh, my $buf, 65536);
      if (defined $n && $n > 0) { write_all(\*STDOUT, frame($fno, $buf)) or exit 1; }
      else { forget($fh); }
    }
  }
}
unlink $sock_path, $pid_file;
