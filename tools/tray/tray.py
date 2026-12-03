#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""房产土地信息系统 —— UOS/Linux 系统托盘。

右键菜单：停止 / 开启系统、关闭系统、重启系统；左键单击打开系统页面。
依赖：系统自带 python3 + GTK3 的 Python 绑定（python3-gi）。
所有需要管理员权限的操作走 pkexec，由桌面弹窗授权。
"""
import os
import subprocess
import sys
import webbrowser

try:
    import fcntl
except ImportError:  # 仅在非 POSIX 上做逻辑自检时用得到；UOS 上必然存在
    fcntl = None

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
ICON = os.path.join(HERE, 'icon.png')
LOG = '/tmp/house-land-tray.log'
SERVICE = 'house-land.service'
DB_SERVICE = 'mysql-house-land.service'


def log(msg):
    try:
        with open(LOG, 'a', encoding='utf-8') as f:
            from datetime import datetime
            f.write(datetime.now().strftime('%Y-%m-%d %H:%M:%S') + '  ' + str(msg) + '\n')
    except Exception:
        pass


def port():
    try:
        with open(os.path.join(ROOT, 'data', 'active-port.txt'), encoding='utf-8') as f:
            return int(f.read().strip())
    except Exception:
        return 8789


def is_running():
    try:
        return subprocess.run(['systemctl', 'is-active', '--quiet', SERVICE],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              timeout=5).returncode == 0
    except Exception:
        return False


def ctl(*args):
    """经 polkit 授权执行 systemctl，不阻塞 GTK 主线程。"""
    try:
        subprocess.Popen(['pkexec', 'systemctl'] + list(args),
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        log('pkexec systemctl ' + ' '.join(args))
    except Exception as e:
        log('执行失败：' + str(e))


def open_page():
    webbrowser.open('http://127.0.0.1:%d/' % port())


def stop_system():
    ctl('stop', SERVICE, DB_SERVICE)


def start_system():
    ctl('start', DB_SERVICE, SERVICE)


def restart_system():
    ctl('restart', DB_SERVICE, SERVICE)


# 单实例：同一用户只允许一个托盘进程
_lock = None
if fcntl is not None:
    _lock = open('/tmp/house-land-tray-%d.lock' % os.getuid(), 'w')
    try:
        fcntl.flock(_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit(0)

try:
    import gi
    gi.require_version('Gtk', '3.0')
    from gi.repository import Gtk, GLib
except Exception as e:
    log('无法加载 GTK3 Python 绑定（python3-gi）：' + str(e))
    sys.exit(2)

toggle_item = None
icon = None


def refresh():
    global toggle_item, icon
    running = is_running()
    if toggle_item is not None:
        toggle_item.set_label('停止系统' if running else '开启系统')
    if icon is not None:
        icon.set_tooltip_text('房产土地信息系统 - ' + ('运行中' if running else '已停止'))
    return True


def on_toggle(_item):
    if is_running():
        stop_system()
    else:
        start_system()
    GLib.timeout_add_seconds(3, refresh)


def on_close(_item):
    stop_system()
    GLib.timeout_add(1500, Gtk.main_quit)


def on_restart(_item):
    restart_system()
    GLib.timeout_add_seconds(3, refresh)


def on_open(_item=None):
    open_page()


def on_popup(_icon, button, time):
    refresh()
    menu.popup(None, None, None, None, button, time)


menu = Gtk.Menu()

toggle_item = Gtk.MenuItem(label='')
toggle_item.connect('activate', on_toggle)
menu.append(toggle_item)

close_item = Gtk.MenuItem(label='关闭系统（停止并退出托盘）')
close_item.connect('activate', on_close)
menu.append(close_item)

restart_item = Gtk.MenuItem(label='重启系统')
restart_item.connect('activate', on_restart)
menu.append(restart_item)

menu.append(Gtk.SeparatorMenuItem())

open_item = Gtk.MenuItem(label='打开系统页面')
open_item.connect('activate', on_open)
menu.append(open_item)

menu.show_all()

if os.path.isfile(ICON):
    icon = Gtk.StatusIcon.new_from_file(ICON)
else:
    icon = Gtk.StatusIcon.new_from_stock(Gtk.STOCK_HOME)
icon.connect('popup-menu', on_popup)
icon.connect('activate', on_open)

refresh()
GLib.timeout_add_seconds(5, refresh)
log('托盘已启动')
Gtk.main()
