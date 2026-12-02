use super::*;
use std::sync::atomic::AtomicU64;

#[test]
#[ignore]
fn compare_listener_cost() {
    use crate::{
        config::{PacingMode, SendConfig, TargetKind},
        engine::Engine,
        log::LogSink,
        source::DataSource,
    };
    let ip = Ipv4Addr::LOCALHOST;
    let port = UdpSocket::bind((ip, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let path = std::env::temp_dir().join(format!("listener-cost-{}.txt", std::process::id()));
    std::fs::write(&path, format!("{}\n", "AA ".repeat(282)).repeat(256)).unwrap();
    let source = Arc::new(DataSource::open(&path).unwrap());
    let modes = if std::env::var_os("UDP_PROBE_DRAIN").is_some() {
        [
            "bare", "poll", "batch", "batch", "bare", "poll", "poll", "batch", "bare",
        ]
    } else {
        [
            "off", "bare", "app", "app", "off", "bare", "bare", "app", "off",
        ]
    };
    for mode in modes {
        let mut receiver = Receiver::default();
        let stop = Arc::new(AtomicBool::new(false));
        let mut worker = None;
        if mode == "app" {
            receiver
                .start(ip.into(), port, None, false, None, None, None)
                .unwrap();
        }
        if matches!(mode, "bare" | "poll" | "batch") {
            let sock = UdpSocket::bind((ip, port)).unwrap();
            socket2::SockRef::from(&sock)
                .set_recv_buffer_size(4 * 1024 * 1024)
                .unwrap();
            sock.set_read_timeout(Some(Duration::from_millis(100)))
                .unwrap();
            let done = stop.clone();
            worker = Some(thread::spawn(move || {
                let mut n = 0;
                let mut buf = [0; 65536];
                let mut hot = false;
                let mut last = Instant::now();
                #[cfg(windows)]
                let cpu_start = thread_cpu_ms();
                while !done.load(Ordering::Relaxed) {
                    match sock.recv_from(&mut buf) {
                        Ok(_) => {
                            n += 1;
                            if mode != "bare" {
                                last = Instant::now();
                                if !hot {
                                    sock.set_nonblocking(true).unwrap();
                                    hot = true;
                                    if mode == "batch" {
                                        thread::sleep(Duration::from_millis(1));
                                    }
                                }
                            }
                        }
                        Err(e)
                            if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
                        {
                            if hot
                                && (mode == "batch" || last.elapsed() >= Duration::from_micros(50))
                            {
                                sock.set_nonblocking(false).unwrap();
                                hot = false;
                            }
                        }
                        Err(e) => panic!("{e}"),
                    }
                }
                #[cfg(windows)]
                eprintln!("receiver_cpu_ms={:.1}", thread_cpu_ms() - cpu_start);
                n
            }));
        }
        let mut c = SendConfig::default();
        c.target.kind = TargetKind::Unicast {
            host: ip.to_string(),
            port,
        };
        c.pacing.mode = PacingMode::Bandwidth;
        c.pacing.target_kbps = 500_000;
        c.pacing.repeat = true;
        c.pacing.repeat_count = 2000;
        let start = Instant::now();
        let e = Engine::start(source.clone(), c, Arc::new(LogSink::default())).unwrap();
        while !e.is_finished() {
            thread::sleep(Duration::from_millis(2));
        }
        let elapsed = start.elapsed().as_secs_f64();
        let s = e.snapshot();
        e.shutdown();
        thread::sleep(Duration::from_millis(200));
        stop.store(true, Ordering::Relaxed);
        receiver.stop();
        let rx = worker.map_or_else(|| receiver.data.lock().packets, |w| w.join().unwrap());
        eprintln!(
            "mode={mode} mbps={:.1} sent={} recv={rx} refused={} buffer_full={} io_errors={}",
            s.sent_bytes as f64 * 8.0 / elapsed / 1e6,
            s.sent_frames,
            s.refused,
            s.dropped_buffer_full,
            s.io_errors
        );
    }
    drop(source);
    std::fs::remove_file(path).unwrap();
}

#[cfg(windows)]
fn thread_cpu_ms() -> f64 {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThread() -> isize;
        fn GetThreadTimes(
            thread: isize,
            created: *mut u64,
            exit: *mut u64,
            kernel: *mut u64,
            user: *mut u64,
        ) -> i32;
    }
    let (mut c, mut e, mut k, mut u) = (0, 0, 0, 0);
    assert_ne!(
        unsafe { GetThreadTimes(GetCurrentThread(), &mut c, &mut e, &mut k, &mut u) },
        0
    );
    (k + u) as f64 / 10_000.0
}

#[test]
#[ignore]
fn measure_replay_to_receiver() {
    use crate::{
        config::{PacingMode, SendConfig, TargetKind},
        engine::Engine,
        log::LogSink,
        source::DataSource,
    };
    for size in [282, 400, 1472] {
        let file = std::env::temp_dir().join(format!(
            "replay-throughput-{}-{size}.txt",
            std::process::id()
        ));
        std::fs::write(&file, format!("{}\n", "AA ".repeat(size)).repeat(256)).unwrap();
        let source = Arc::new(DataSource::open(&file).unwrap());
        for unlimited in [false, true] {
            let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
            let mut r = Receiver::default();
            r.start(ip, 0, None, false, None, None, None).unwrap();
            let mut config = SendConfig::default();
            config.target.kind = TargetKind::Unicast {
                host: ip.to_string(),
                port: r.data.lock().address.unwrap().port(),
            };
            config.pacing.repeat = true;
            config.pacing.repeat_count = 1000;
            config.pacing.interval_us = 0;
            if !unlimited {
                config.pacing.mode = PacingMode::Bandwidth;
                config.pacing.target_kbps = 1_200_000;
            }
            let start = Instant::now();
            let engine =
                Engine::start(source.clone(), config, Arc::new(LogSink::default())).unwrap();
            while !engine.is_finished() {
                thread::sleep(Duration::from_millis(2));
            }
            let elapsed = start.elapsed().as_secs_f64();
            let snap = engine.snapshot();
            engine.shutdown();
            thread::sleep(Duration::from_millis(300));
            r.stop();
            let s = r.data.lock();
            eprintln!("REPLAY size={size} unlimited={unlimited} tx_mbps={:.1} rx_mbps={:.1} sent={} recv={} snd_drops={} io_errors={}",snap.sent_bytes as f64*8.0/elapsed/1e6,s.bytes as f64*8.0/elapsed/1e6,snap.sent_frames,s.packets,snap.dropped_buffer_full,snap.io_errors);
        }
        drop(source);
        std::fs::remove_file(file).unwrap();
    }
}

#[test]
#[ignore]
fn compare_udp_tcp_frame_sizes() {
    use crate::{
        config::{SendConfig, TargetKind},
        engine::Engine,
        log::LogSink,
        source::DataSource,
    };
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    for size in [64, 282, 512, 1024, 1472, 4096, 8192] {
        let path = std::env::temp_dir().join(format!(
            "frame-size-probe-{}-{size}.txt",
            std::process::id()
        ));
        std::fs::write(&path, format!("{}\n", "AA ".repeat(size)).repeat(256)).unwrap();
        let source = Arc::new(DataSource::open(&path).unwrap());
        for trial in 1..=3 {
            for tcp in [trial == 2, trial != 2] {
                let mut r = Receiver::default();
                r.start(
                    ip,
                    0,
                    None,
                    false,
                    None,
                    tcp.then_some(Framing::Fixed { size }),
                    None,
                )
                .unwrap();
                let port = r.data.lock().address.unwrap().port();
                let host = ip.to_string();
                let mut cfg = SendConfig::default();
                cfg.target.kind = if tcp {
                    TargetKind::Tcp { host, port }
                } else {
                    TargetKind::Unicast { host, port }
                };
                cfg.pacing.interval_us = 0;
                cfg.pacing.repeat = true;
                cfg.pacing.repeat_count = 512;
                let start = Instant::now();
                let e = Engine::start(source.clone(), cfg, Arc::new(LogSink::default())).unwrap();
                while !e.is_finished() {
                    thread::sleep(Duration::from_millis(1));
                }
                let tx_time = start.elapsed().as_secs_f64();
                let s = e.snapshot();
                e.shutdown();
                let deadline = Instant::now() + Duration::from_secs(2);
                let mut last_count = r.data.lock().packets;
                let mut last_change = Instant::now();
                while last_count < s.sent_frames && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(1));
                    let now = r.data.lock().packets;
                    if now != last_count {
                        last_count = now;
                        last_change = Instant::now();
                    }
                }
                let rx_time = last_change.duration_since(start).as_secs_f64();
                r.stop();
                let stats = r.data.lock();
                eprintln!("SIZE size={size} tcp={tcp} trial={trial} tx={:.1} rx={:.1} kfps={:.2} sent={} received={} send_errors={} decode_errors={}",s.sent_bytes as f64*8e-6/tx_time,stats.bytes as f64*8e-6/rx_time,stats.packets as f64/rx_time/1000.,s.sent_frames,stats.packets,s.io_errors+s.refused+s.dropped_buffer_full,stats.decode_errors);
                assert_eq!(stats.bytes, stats.packets * size as u64);
            }
        }
        drop(source);
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
#[ignore]
fn measure_udp_ceiling() {
    let ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    for (size, mbps, lanes) in [
        (400, 370, 4),
        (400, 600, 4),
        (400, 1200, 4),
        (400, 1200, 1),
        (282, 600, 4),
        (64, 370, 4),
        (1472, 600, 4),
        (1472, 1200, 4),
    ] {
        for bare in [false, true] {
            let mut r = Receiver::default();
            let count = Arc::new(AtomicU64::new(0));
            let stop = Arc::new(AtomicBool::new(false));
            let mut worker = None;
            let target = if bare {
                let socket = UdpSocket::bind((ip, 0)).unwrap();
                socket2::SockRef::from(&socket)
                    .set_recv_buffer_size(4 * 1024 * 1024)
                    .unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_millis(100)))
                    .unwrap();
                let addr = socket.local_addr().unwrap();
                let count = count.clone();
                let stop = stop.clone();
                worker = Some(thread::spawn(move || {
                    let mut buf = [0; 65536];
                    while !stop.load(Ordering::Relaxed) {
                        match socket.recv_from(&mut buf) {
                            Ok(_) => {
                                count.fetch_add(1, Ordering::Relaxed);
                            }
                            Err(e)
                                if matches!(
                                    e.kind(),
                                    ErrorKind::WouldBlock | ErrorKind::TimedOut
                                ) =>
                            {
                                ()
                            }
                            Err(e) => panic!("{e}"),
                        }
                    }
                }));
                addr
            } else {
                r.start(ip, 0, None, false, None, None, None).unwrap();
                r.data.lock().address.unwrap()
            };
            let start = Instant::now() + Duration::from_millis(50);
            let end = start + Duration::from_secs(4);
            let payload = vec![1; size];
            let sent = thread::scope(|scope| {
                let mut workers = vec![];
                for _ in 0..lanes {
                    let payload = &payload;
                    workers.push(scope.spawn(move || {
                        let socket = UdpSocket::bind((ip, 0)).unwrap();
                        let mut sent = 0u64;
                        while Instant::now() < start {
                            std::hint::spin_loop();
                        }
                        while Instant::now() < end {
                            let due = start
                                + Duration::from_nanos(
                                    sent * size as u64 * 8 * 1000 * lanes / mbps,
                                );
                            while Instant::now() < due {
                                std::hint::spin_loop();
                            }
                            for _ in 0..16 {
                                socket.send_to(payload, target).unwrap();
                            }
                            sent += 16;
                        }
                        sent
                    }));
                }
                workers.into_iter().map(|w| w.join().unwrap()).sum::<u64>()
            });
            let elapsed = start.elapsed().as_secs_f64();
            thread::sleep(Duration::from_millis(300));
            stop.store(true, Ordering::Relaxed);
            if let Some(w) = worker {
                w.join().unwrap();
            }
            r.stop();
            let rx = if bare {
                count.load(Ordering::Relaxed)
            } else {
                r.data.lock().packets
            };
            let scale = size as f64 * 8.0 / elapsed / 1e6;
            eprintln!("RESULT size={size} target={mbps} lanes={lanes} bare={bare} tx={:.1} rx={:.1} kpps={:.1} sent={sent} received={rx} loss={:.2}%",sent as f64*scale,rx as f64*scale,rx as f64/elapsed/1000.0,100.0*(sent-rx) as f64/sent as f64);
        }
    }
}
