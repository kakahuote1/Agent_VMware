import {gzipSync} from "node:zlib";
import {ensure} from "../common.js";

// Alpine's initramfs reads an apkovl tarball before starting OpenRC. Only the
// public client key is on the ISO. The host key originates inside the guest.
function archive(entries:[string,string,number,string?][]){
  const blocks:Buffer[]=[];
  for(const [name,body,mode,target] of entries){
    const bytes=Buffer.from(body),header=Buffer.alloc(512);
    const number=(at:number,value:number,len=8)=>header.write(value.toString(8).padStart(len-1,"0")+"\0",at);
    header.write(name);number(100,mode);number(108,0);number(116,0);number(124,bytes.length,12);number(136,0,12);
    header.fill(32,148,156);header.write(target?"2":"0",156);
    if(target)header.write(target,157);
    header.write("ustar\0"+"00",257);number(148,header.reduce((a,b)=>a+b,0),7);
    blocks.push(header,bytes,Buffer.alloc((512-bytes.length%512)%512));
  }
  return gzipSync(Buffer.concat([...blocks,Buffer.alloc(1024)]));
}
export function bootImage(image:Buffer){
  const original="SERIAL 0 115200\nTIMEOUT 10\nPROMPT 1\nDEFAULT virt\n\nLABEL virt\nMENU LABEL Linux virt\nKERNEL /boot/vmlinuz-virt\nINITRD /boot/initramfs-virt\nFDTDIR /boot/dtbs-virt\nAPPEND modules=loop,squashfs,sd-mod,usb-storage quiet \n";
  const at=image.indexOf(original);
  const boot="SERIAL 0 115200\nDEFAULT virt\nLABEL virt\nKERNEL /boot/vmlinuz-virt\nINITRD /boot/initramfs-virt\nAPPEND modules=loop,squashfs,sd-mod apkovl=/dev/sr1:iso9660:avm.apkovl.tar.gz console=ttyS0,115200\n";
  ensure(at>=0&&at===image.lastIndexOf(original)&&boot.length<=original.length,"MEDIA_INVALID","启动配置和模板不匹配");
  image.write(boot.padEnd(original.length," "),at);
  return image;
}
export function alpineSeed(publicKey:string,nonce:string,fallback=""){
  ensure(!fallback||/^(?:\d{1,3}\.){3}\d{1,3}$/.test(fallback),"INSTALL_NETWORK","无效的仅主机网络地址");
  ensure(/^ssh-ed25519 [a-zA-Z0-9+/]{68}$/.test(publicKey)&&/^[a-f0-9]{32}$/.test(nonce),"INSTALL_KEY","需要专用公钥与安装标识");
  const script=`#!/bin/sh
exec >/dev/ttyS0 2>&1
set -eu
umask 077
stage=init
trap 'echo AVM-FAIL $stage' EXIT
echo AVM-INIT
passwd -l root >/dev/null
stage=disk
modprobe mptspi || true
modprobe ext4 || true
for n in 1 2 3 4 5; do [ -b /dev/sda ] && break; sleep 1; done
[ -b /dev/sda ] && [ ! -b /dev/sdb ] || exit 1
mkdir -p /srv/avm
if ! mount -t ext4 -o nodev,nosuid /dev/sda /srv/avm; then
  # Never format an existing disk. The template accepts only a fully zero 1 GiB device.
  [ "$(cat /sys/block/sda/size)" = "2097152" ] || exit 1
  [ "$(sha256sum /dev/sda | cut -d' ' -f1)" = "49bc20df15e412a64472421e13fe86ff1c5165e18b2afccf160d4dc19fe68a14" ] || exit 1
  mkfs.ext4 -q -F -m 0 /dev/sda
  mount -t ext4 -o nodev,nosuid /dev/sda /srv/avm
  echo ${nonce} >/srv/avm/owner
  tr -d '-' </proc/sys/kernel/random/uuid >/srv/avm/machine-id
  ssh-keygen -q -t ed25519 -N '' -f /srv/avm/host
fi
[ "$(cat /srv/avm/owner)" = "${nonce}" ] || exit 1
cat /srv/avm/machine-id >/etc/machine-id
chmod 644 /etc/machine-id
stage=account
chmod 711 /srv/avm
adduser -D -H -h /srv/avm/home -s /bin/sh avm
# A non-password account. OpenSSH accepts only the dedicated public key.
sed -i 's/^avm:[^:]*:/avm:*:/' /etc/shadow
mkdir -p /srv/avm/home/work
chown avm:avm /srv/avm/home /srv/avm/home/work
echo '${publicKey}' >/etc/avm.pub
chmod 644 /etc/avm.pub
stage=network
modprobe e1000e || true
ip link set lo up
ip link set eth0 up
if ! udhcpc -n -q -i eth0 -t 3 -T 2; then
  candidate='${fallback}'
  [ -n "$candidate" ] || exit 1
  arping -D -I eth0 -c 3 -w 5 "$candidate" || exit 1
  ip addr add "$candidate/24" dev eth0
fi
ip=$(ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1)
[ -n "$ip" ]
stage=sshd
cat >/etc/ssh/avm.conf <<EOF
ListenAddress $ip
HostKey /srv/avm/host
AllowUsers avm
AuthorizedKeysFile /etc/avm.pub
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
DisableForwarding yes
PermitUserEnvironment no
Subsystem sftp internal-sftp
EOF
/usr/sbin/sshd -f /etc/ssh/avm.conf
sync
trap - EXIT
echo "AVM1 ${nonce} $ip $(cut -d' ' -f1-2 /srv/avm/host.pub)"
`;
  return archive([
    ["etc/.default_boot_services","",0o644],
    ["etc/hostname","avm\n",0o644],
    ["etc/apk/world","alpine-base\nopenssh\ne2fsprogs\n",0o644],
    ["etc/runlevels/default/local","",0o777,"/etc/init.d/local"],
    ["etc/local.d/avm.start",script,0o700]
  ]);
}
