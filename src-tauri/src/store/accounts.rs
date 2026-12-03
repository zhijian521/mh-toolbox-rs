//! 账号账目共用查询及写入；跨领域事务仍由父模块编排。
use rusqlite::{params, Connection};

use super::{delete_missing_rows, AccountEntry};

/// `account_load` 的本体。与 `load_income` 同一个理由拆出来：测试能对着临时目录跑。
pub(super) fn load_accounts(conn: &Connection) -> Result<Vec<AccountEntry>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, date, character_id, kind, currency, category, channel, amount, note, \
             created_at, source, assets FROM account_entries ORDER BY date DESC, created_at DESC",
        )
        .map_err(|error| format!("准备账号查询失败：{error}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(AccountEntry {
                id: row.get(0)?,
                date: row.get(1)?,
                character_id: row.get(2)?,
                kind: row.get(3)?,
                currency: row.get(4)?,
                category: row.get(5)?,
                channel: row.get(6)?,
                amount: row.get(7)?,
                note: row.get(8)?,
                created_at: row.get(9)?,
                source: row.get(10)?,
                assets: serde_json::from_str(&row.get::<_, String>(11)?).map_err(|error| {
                    rusqlite::Error::FromSqlConversionFailure(
                        11,
                        rusqlite::types::Type::Text,
                        Box::new(error),
                    )
                })?,
            })
        })
        .map_err(|error| format!("读账号账本失败：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("读账号账本失败：{error}"))?;
    Ok(rows)
}

pub(super) fn save_accounts(conn: &mut Connection, entries: &[AccountEntry]) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|error| format!("开事务失败：{error}"))?;
    write_account_entries(&tx, entries)?;
    tx.commit().map_err(|error| format!("提交失败：{error}"))
}

pub(super) fn write_account_entries(conn: &Connection, entries: &[AccountEntry]) -> Result<(), String> {
    delete_missing_rows(
        conn,
        "DELETE FROM account_entries WHERE id NOT IN (SELECT value FROM json_each(?1))",
        entries.iter().map(|entry| &entry.id),
    )?;
    for entry in entries {
        insert_account_entry(conn, entry)?;
    }
    Ok(())
}

pub(super) fn insert_account_entry(conn: &Connection, entry: &AccountEntry) -> Result<(), String> {
    let mut statement = conn
        .prepare_cached(
            "INSERT INTO account_entries
                (id, date, character_id, kind, currency, category, channel, amount, note, created_at, source, assets)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                date = excluded.date, character_id = excluded.character_id, kind = excluded.kind, currency = excluded.currency,
                category = excluded.category, channel = excluded.channel, amount = excluded.amount, note = excluded.note,
                created_at = excluded.created_at, source = excluded.source, assets = excluded.assets
             WHERE (date, character_id, kind, currency, category, channel, amount, note, created_at, source, assets) IS NOT
                (excluded.date, excluded.character_id, excluded.kind, excluded.currency, excluded.category, excluded.channel, excluded.amount, excluded.note, excluded.created_at, excluded.source, excluded.assets)",
        )
        .map_err(|error| format!("准备账本写入失败：{error}"))?;
    statement
        .execute(
            params![
                entry.id,
                entry.date,
                entry.character_id,
                entry.kind,
                entry.currency,
                entry.category,
                entry.channel,
                entry.amount,
                entry.note,
                entry.created_at,
                entry.source,
                serde_json::to_string(&entry.assets)
                    .map_err(|error| format!("保存交易快照失败：{error}"))?,
            ],
        )
        .map_err(|error| format!("写账号记录失败：{error}"))?;
    Ok(())
}
