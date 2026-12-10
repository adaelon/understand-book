//! read-tools CLI:headless 驱动确定性叶子工具与 `.ubk` 书包管理 `[ADR-0024 / ADR-0202]`。
//!   read-tools <book_dir_or_ubk> manifest [lid]
//!   read-tools <book_dir_or_ubk> text <lid> [end_lid]
//!   read-tools <book_dir_or_ubk> context <lid> [near|mid|far] [k]
//!   read-tools <book_dir_or_ubk> concept <name>
//!   read-tools pack <book_dir> <out.ubk> [--mode full|lens] [--title <title>] [--license <spdx>] [--source-url <url>] [--edition <ver>] [--omit-assets]
//!   read-tools unpack <book.ubk> <out_dir>
//!   read-tools hydrate <book.ubk> <source_txt_or_dir>
//!   read-tools inspect <book.ubk>
use read_tools::{
    ubk::{hydrate_ubk, inspect_ubk, pack_ubk, unpack_ubk, PackUbkOptions, UbkMode},
    Book,
};
use std::{path::Path, process::exit};

fn print_usage() -> ! {
    eprintln!(
        "usage:
  read-tools <book_dir_or_ubk> manifest [lid] | text <lid> [end_lid] | context <lid> [near|mid|far] [k] | concept <name> | paper_reading_guide [mode] [stage]
  read-tools pack <book_dir> <out.ubk> [--mode full|lens] [--title <title>] [--license <spdx>] [--source-url <url>] [--edition <ver>] [--omit-assets]
  read-tools unpack <book.ubk> <out_dir>
  read-tools hydrate <book.ubk> <source_txt_or_dir>
  read-tools inspect <book.ubk>"
    );
    exit(2);
}

fn run_pack(args: &[String]) -> ! {
    if args.len() < 4 {
        print_usage();
    }
    let book_dir = Path::new(&args[2]);
    let out_file = Path::new(&args[3]);
    let mut opts = PackUbkOptions::default();
    let mut i = 4;
    while i < args.len() {
        match args[i].as_str() {
            "--mode" => {
                i += 1;
                let Some(val) = args.get(i) else { print_usage() };
                opts.mode = match UbkMode::parse(val) {
                    Ok(m) => m,
                    Err(e) => {
                        eprintln!("{e}");
                        exit(2);
                    }
                };
            }
            "--title" => {
                i += 1;
                opts.title = args.get(i).cloned();
            }
            "--license" => {
                i += 1;
                opts.license = args.get(i).cloned();
            }
            "--source-url" => {
                i += 1;
                opts.source_url = args.get(i).cloned();
            }
            "--edition" => {
                i += 1;
                opts.edition = args.get(i).cloned();
            }
            "--omit-assets" => {
                opts.include_assets = false;
            }
            other => {
                eprintln!("未知 pack 参数: {other}");
                exit(2);
            }
        }
        i += 1;
    }
    match pack_ubk(book_dir, out_file, &opts) {
        Ok(summary) => {
            println!("{}", serde_json::to_string_pretty(&summary).unwrap());
            exit(0);
        }
        Err(e) => {
            eprintln!("打包失败: {e}");
            exit(1);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        print_usage();
    }

    match args[1].as_str() {
        "pack" => run_pack(&args),
        "unpack" => {
            if args.len() < 4 {
                print_usage();
            }
            match unpack_ubk(Path::new(&args[2]), Path::new(&args[3])) {
                Ok(count) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&serde_json::json!({
                            "ok": true,
                            "files_unpacked": count,
                            "out_dir": args[3],
                        }))
                        .unwrap()
                    );
                    exit(0);
                }
                Err(e) => {
                    eprintln!("解包失败: {e}");
                    exit(1);
                }
            }
        }
        "hydrate" => {
            if args.len() < 4 {
                print_usage();
            }
            match hydrate_ubk(Path::new(&args[2]), Path::new(&args[3])) {
                Ok(summary) => {
                    println!("{}", serde_json::to_string_pretty(&summary).unwrap());
                    exit(0);
                }
                Err(e) => {
                    eprintln!("注水失败: {e}");
                    exit(1);
                }
            }
        }
        "inspect" => match inspect_ubk(Path::new(&args[2])) {
            Ok(summary) => {
                println!("{}", serde_json::to_string_pretty(&summary).unwrap());
                exit(0);
            }
            Err(e) => {
                eprintln!("读取书包信息失败: {e}");
                exit(1);
            }
        },
        _ => {}
    }

    let (dir, cmd) = (&args[1], args[2].as_str());
    let book = match Book::load(dir) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("加载失败: {e}");
            exit(1);
        }
    };
    match cmd {
        "manifest" => {
            let m = book.manifest();
            match args.get(3) {
                Some(lid) => {
                    let node = m.tree.iter().find(|n| &n.lid == lid);
                    let stats = m.stats_by_lid.get(lid);
                    println!(
                        "{}",
                        serde_json::to_string_pretty(
                            &serde_json::json!({ "node": node, "stats": stats })
                        )
                        .unwrap()
                    );
                }
                None => {
                    let tops: Vec<_> = m.tree.iter().filter(|n| !n.lid.contains('.')).collect();
                    println!("tree 节点数={}  顶层={}", m.tree.len(), tops.len());
                    for n in tops.iter().take(5) {
                        let s = &m.stats_by_lid[&n.lid];
                        println!(
                            "  {}  child={} leaf={} anchored={} span=[{},{})",
                            n.lid,
                            s.child_count,
                            s.leaf_count,
                            s.anchored_nodes,
                            n.span.start,
                            n.span.end
                        );
                    }
                }
            }
        }
        "text" => {
            let lid = args.get(3).map(String::as_str).unwrap_or("");
            let end = args.get(4).map(String::as_str);
            match book.text(lid, end) {
                Ok(t) => println!("{t}"),
                Err(e) => {
                    println!("{}", serde_json::to_string_pretty(&e).unwrap());
                    exit(1);
                }
            }
        }
        "context" => {
            let lid = args.get(3).map(String::as_str).unwrap_or("");
            let granularity = args.get(4).map(String::as_str);
            let k = args.get(5).map(|s| {
                if s == "all" {
                    usize::MAX
                } else {
                    s.parse().unwrap_or(read_tools::DEFAULT_NEAR_K)
                }
            });
            match book.context(lid, granularity, k) {
                Ok(c) => println!("{}", serde_json::to_string_pretty(&c).unwrap()),
                Err(e) => {
                    println!("{}", serde_json::to_string_pretty(&e).unwrap());
                    exit(1);
                }
            }
        }
        "concept" => {
            let name = args.get(3).map(String::as_str).unwrap_or("");
            match book.concept(name) {
                Ok(c) => println!("{}", serde_json::to_string_pretty(&c).unwrap()),
                Err(e) => {
                    println!("{}", serde_json::to_string_pretty(&e).unwrap());
                    exit(1);
                }
            }
        }
        "paper_reading_guide" => {
            match book.paper_reading_guide(
                args.get(3).map(String::as_str),
                args.get(4).map(String::as_str),
            ) {
                Ok(guide) => println!("{}", serde_json::to_string_pretty(&guide).unwrap()),
                Err(e) => {
                    println!("{}", serde_json::to_string_pretty(&e).unwrap());
                    exit(1);
                }
            }
        }
        other => {
            eprintln!("未知命令: {other}(支持 manifest/text/context/concept/pack/unpack/hydrate/inspect)");
            exit(2);
        }
    }
}
