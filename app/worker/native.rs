//! AW1. Only the controller's bounded integer operations are implemented.
//! There is no source loader, compiler, shell or user-supplied executable.
#![forbid(unsafe_code)]
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BINARY: &str = "/usr/local/bin/aw-native";
const LIMIT: i64 = (1 << 53) - 1;
const READY: &str = "aw-integer-v1";
type Error = Box<dyn std::error::Error>;

fn exact(n: i64) -> Option<i64> {
    (-LIMIT..=LIMIT).contains(&n).then_some(n)
}

fn scalar(program: &[&str], row: &[i64]) -> Option<i64> {
    if program.len() > 64 || row.len() > 12 {
        return None;
    }
    let mut stack = Vec::with_capacity(program.len());
    for token in program {
        let value = if let Some(index) = token.strip_prefix('v') {
            *row.get(index.parse::<usize>().ok()?)?
        } else if let Some(number) = token.strip_prefix('c') {
            number.parse::<i64>().ok()?
        } else {
            let b: i64 = stack.pop()?;
            match *token {
                "neg" => -b,
                "abs" => b.abs(),
                "sq" => b.checked_mul(b)?,
                "add" => stack.pop()?.checked_add(b)?,
                "sub" => stack.pop()?.checked_sub(b)?,
                "mul" => stack.pop()?.checked_mul(b)?,
                "div" if b > 0 => stack.pop()?.div_euclid(b),
                "mod" if b > 0 => stack.pop()?.rem_euclid(b),
                "min" => stack.pop()?.min(b),
                "max" => stack.pop()?.max(b),
                _ => return None,
            }
        };
        stack.push(exact(value)?);
    }
    if stack.len() != 1 {
        return None;
    }
    stack.pop()
}

fn charge(gross: i64, discount: i64) -> i64 {
    let net = gross * (100 - discount) / 100;
    if net >= 50_000 {
        net
    } else {
        net + 3000
    }
}

fn calculate(command: &str, raw: &str) -> Option<i64> {
    if raw.len() > 73728 || command.len() > 1280 {
        return None;
    }
    let mut row = Vec::new();
    if !raw.is_empty() {
        for n in raw.split(',') {
            if row.len() >= 4096 {
                return None;
            }
            row.push(exact(n.parse().ok()?)?);
        }
    }
    let words: Vec<_> = command.split_whitespace().collect();
    let value = match words.as_slice() {
        ["integer", program @ ..] => scalar(program, &row)?,
        ["len"] => row.len() as i64,
        ["min"] => *row.iter().min()?,
        ["max"] => *row.iter().max()?,
        ["sum"] => row
            .iter()
            .try_fold(0_i64, |s, x| exact(s.checked_add(*x)?))?,
        ["squares"] => row
            .iter()
            .try_fold(0_i64, |s, x| exact(s.checked_add(x.checked_mul(*x)?)?))?,
        ["range_sum"] if row.len() == 1 && (0..=5_000_000).contains(&row[0]) => {
            let n = row[0];
            n * (n - 1) / 2
        }
        ["range_squares"] if row.len() == 1 && (0..=300_000).contains(&row[0]) => {
            let n = row[0];
            n * (n - 1) * (2 * n - 1) / 6
        }
        ["checkout"]
            if !row.is_empty()
                && row.len() % 2 == 1
                && row.len() <= 2049
                && (0..=100).contains(&row[0])
                && row[1..].iter().all(|n| (0..=100_000).contains(n)) =>
        {
            let gross = row[1..].chunks_exact(2).map(|line| line[0] * line[1]).sum();
            charge(gross, row[0])
        }
        ["price_sweep"] => {
            let [discount, a, na, b, nb, c, nc, count]: [i64; 8] = row.try_into().ok()?;
            if !(0..=100).contains(&discount)
                || !(0..=1_000_000).contains(&count)
                || [a, b, c].iter().any(|n| !(0..=25_000).contains(n))
                || [na, nb, nc].iter().any(|n| !(0..=10).contains(n))
            {
                return None;
            }
            let fixed = b * nb + c * nc;
            (0..count)
                .map(|i| charge((a + i % 2501) * na + fixed, discount))
                .sum()
        }
        _ => return None,
    };
    exact(value)
}

// One fixed non-root executable per row. Arguments are passed directly, never
// interpolated into a shell. Output is at most one checked integer.
fn invoke(command: &str, row: &str, timeout: Duration) -> Result<String, Error> {
    let start = Instant::now();
    let mut child = Command::new(BINARY)
        .args(["compute", command, row])
        .env_clear()
        .current_dir("/tmp")
        .gid(65534)
        .uid(65534)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let pid = child.id();
    let field = loop {
        if start.elapsed() >= timeout {
            let _ = child.kill();
            child.wait()?;
            break "\"ok\":false,\"error\":\"timeout\"".to_string();
        }
        if let Some(status) = child.try_wait()? {
            if !status.success() {
                return Err("arithmetic rejected".into());
            }
            let output = child.wait_with_output()?;
            let n = exact(std::str::from_utf8(&output.stdout)?.trim().parse()?).ok_or("result")?;
            break format!("\"ok\":true,\"value\":{n}");
        }
        std::thread::sleep(Duration::from_micros(400));
    };
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    Ok(format!(
        "{{{field},\"pid\":{pid},\"durationMs\":{ms:.3},\"cpuMs\":null,\"peakKiB\":null}}\n"
    ))
}

fn serve() -> Result<(), Error> {
    let listener = TcpListener::bind("127.0.0.1:17777")?;
    std::fs::write("/tmp/aw-ready", READY)?;
    let mut pinned = None;
    loop {
        let (peer, _) = listener.accept()?;
        // Exactly one request at a time. No input or output is retained by
        // the listener. Only the fixed integer operation can survive a call.
        request(peer, &mut pinned)?;
    }
}

fn pin(pinned: &mut Option<String>, command: &str) -> Result<(), Error> {
    match pinned {
        Some(previous) if previous != command => Err("kernel changed".into()),
        None => {
            *pinned = Some(command.to_owned());
            Ok(())
        }
        _ => Ok(()),
    }
}

fn request(mut peer: TcpStream, pinned: &mut Option<String>) -> Result<(), Error> {
    peer.set_read_timeout(Some(Duration::from_secs(12)))?;
    let mut reader = BufReader::new((&peer).take(1_048_576));
    let mut raw = String::new();
    reader.read_line(&mut raw)?;
    let mut header = raw.strip_suffix('\n').ok_or("header")?.splitn(4, ' ');
    if header.next() != Some("AW1") {
        return Err("unsupported protocol".into());
    }
    let seconds = header.next().ok_or("timeout")?.parse::<u64>()?;
    let count = header.next().ok_or("count")?.parse::<usize>()?;
    let command = header.next().ok_or("command")?;
    if !(1..=10).contains(&seconds)
        || !(1..=16).contains(&count)
        || command.len() > 1280
        || !command
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || matches!(v, b' ' | b'_'))
    {
        return Err("invalid request".into());
    }
    pin(pinned, command)?;
    let mut rows = Vec::with_capacity(count);
    for _ in 0..count {
        let mut line = String::new();
        reader.read_line(&mut line)?;
        if line.pop() != Some('\n') {
            return Err("short request".into());
        }
        rows.push(line);
    }
    drop(reader);
    for row in rows {
        if row.len() > 73728
            || !row
                .bytes()
                .all(|v| v.is_ascii_digit() || matches!(v, b',' | b'-'))
        {
            return Err("integer row required".into());
        }
        let resp = invoke(command, &row, Duration::from_secs(seconds))?;
        peer.write_all(resp.as_bytes())?;
    }
    Ok(())
}

fn main() -> Result<(), Error> {
    let args: Vec<String> = std::env::args().collect();
    match args.as_slice() {
        [_] => serve(),
        [_, action, command, raw] if action == "compute" => {
            let n = calculate(command, raw).ok_or("invalid native calculation")?;
            println!("{n}");
            Ok(())
        }
        _ => Err("unknown request".into()),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn pool_rejects_changed_operation() {
        let mut key = None;
        assert!(super::pin(&mut key, "integer v0 sq").is_ok());
        assert!(super::pin(&mut key, "integer v0 sq").is_ok());
        assert!(super::pin(&mut key, "integer v0 c5 add").is_err());
        assert!(super::pin(&mut key, "sum").is_err());
    }
    use super::*;
    #[test]
    fn expressions() {
        assert_eq!(
            calculate("integer v0 v1 mul c100 v2 sub mul c100 div", "250,3,7"),
            Some(697)
        );
        assert_eq!(calculate("integer v0 c3 div", "-4"), Some(-2));
        assert_eq!(calculate("integer v0 c3 mod", "-4"), Some(2));
        assert_eq!(
            calculate("integer v0 abs c4 min c3 max neg", "-6"),
            Some(-4)
        );
        assert_eq!(calculate("integer v0 sq v1 sub", "-7,1"), Some(48));
    }
    #[test]
    fn reductions() {
        for (op, expected) in [
            ("sum", 4),
            ("min", -2),
            ("max", 5),
            ("len", 3),
            ("squares", 30),
        ] {
            assert_eq!(calculate(op, "-2,1,5"), Some(expected));
        }
        assert_eq!(calculate("sum", ""), Some(0));
        assert_eq!(calculate("min", ""), None);
        assert_eq!(calculate("range_sum", "5000000"), Some(12_499_997_500_000));
        assert_eq!(
            calculate("range_squares", "300000"),
            Some(8_999_955_000_050_000)
        );
        assert_eq!(calculate("range_squares", "0"), Some(0));
    }
    #[test]
    fn pricing() {
        assert_eq!(
            calculate("checkout", "0,20000,1,9999,2,5001,2"),
            Some(50000)
        );
        assert_eq!(
            calculate("price_sweep", "5,900,1,3200,1,700,1,1"),
            Some(7560)
        );
        assert_eq!(calculate("price_sweep", "5,900,1,3200,1,700,1,0"), Some(0));
        assert_eq!(calculate("checkout", "0"), Some(3000));
    }
    #[test]
    fn rejects_invalid_plans() {
        for (cmd, data) in [
            ("other", "1"),
            ("integer v3", "2"),
            ("range_sum", "5000001"),
            ("integer v0 c0 div", "1"),
            ("integer v0 sq", "9007199254740991"),
            ("sum", "9007199254740991,1"),
            ("squares", "-9223372036854775808"),
            ("checkout", "35,1"),
            ("checkout", "101,1,1"),
            ("price_sweep", "0,1,1,2,2,3,3,1000001"),
            ("min", "1,bad"),
        ] {
            assert_eq!(calculate(cmd, data), None);
        }
    }
}
