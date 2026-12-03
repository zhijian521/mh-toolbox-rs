//! 收益与速记单价共用查询及写入；跨领域事务仍由父模块编排。
use rusqlite::{params, Connection};

use super::{delete_missing_rows, IncomeEntry, IncomePayload, QuickPrice};

/// `income_load` 的本体。与 `load_items` 同一个理由拆出来：测试能对着临时目录跑。
pub(super) fn load_income(conn: &Connection) -> Result<IncomePayload, String> {
    let mut entry_stmt = conn
        .prepare(
            "SELECT id, date, character_id, kind, amount, item_name, note, created_at
             FROM income_entries ORDER BY date DESC, created_at DESC",
        )
        .map_err(|error| format!("准备收益查询失败：{error}"))?;
    let entries = entry_stmt
        .query_map([], |row| {
            Ok(IncomeEntry {
                id: row.get(0)?,
                date: row.get(1)?,
                character_id: row.get(2)?,
                kind: row.get(3)?,
                amount: row.get(4)?,
                item: row.get(5)?,
                note: row.get(6)?,
                created_at: row.get(7)?,
            })
        })
        .map_err(|error| format!("读收益失败：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("读收益失败：{error}"))?;

    let mut price_stmt = conn
        .prepare("SELECT item_id, price FROM quick_prices ORDER BY item_id")
        .map_err(|error| format!("准备单价查询失败：{error}"))?;
    let prices = price_stmt
        .query_map([], |row| {
            Ok(QuickPrice {
                item_id: row.get(0)?,
                price: row.get(1)?,
            })
        })
        .map_err(|error| format!("读单价失败：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("读单价失败：{error}"))?;

    Ok(IncomePayload { entries, prices })
}

pub(super) fn save_income(conn: &mut Connection, payload: &IncomePayload) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|error| format!("开事务失败：{error}"))?;

    delete_missing_rows(
        &tx,
        "DELETE FROM income_entries WHERE id NOT IN (SELECT value FROM json_each(?1))",
        payload.entries.iter().map(|entry| &entry.id),
    )?;
    delete_missing_rows(
        &tx,
        "DELETE FROM quick_prices WHERE item_id NOT IN (SELECT value FROM json_each(?1))",
        payload.prices.iter().map(|price| price.item_id),
    )?;

    for entry in &payload.entries {
        insert_income_entry(&tx, entry)?;
    }
    for price in &payload.prices {
        insert_quick_price(&tx, price)?;
    }

    tx.commit().map_err(|error| format!("提交失败：{error}"))?;
    Ok(())
}

/// 新增或更新一条收益，保留没有变化的行。
pub(super) fn insert_income_entry(conn: &Connection, entry: &IncomeEntry) -> Result<(), String> {
    let mut statement = conn
        .prepare_cached(
            "INSERT INTO income_entries
                (id, date, character_id, kind, amount, item_name, note, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                date = excluded.date, character_id = excluded.character_id, kind = excluded.kind,
                amount = excluded.amount, item_name = excluded.item_name, note = excluded.note,
                created_at = excluded.created_at
             WHERE (date, character_id, kind, amount, item_name, note, created_at) IS NOT
                (excluded.date, excluded.character_id, excluded.kind, excluded.amount, excluded.item_name, excluded.note, excluded.created_at)",
        )
        .map_err(|error| format!("准备账本写入失败：{error}"))?;
    statement
        .execute(
            params![
                entry.id,
                entry.date,
                entry.character_id,
                entry.kind,
                entry.amount,
                entry.item,
                entry.note,
                entry.created_at,
            ],
        )
        .map_err(|error| format!("写收益失败：{error}"))?;
    Ok(())
}

/// 写一件物品的单价。一件一行，主键是物品 id。
pub(super) fn insert_quick_price(conn: &Connection, price: &QuickPrice) -> Result<(), String> {
    let mut statement = conn
        .prepare_cached(
            "INSERT INTO quick_prices (item_id, price) VALUES (?1, ?2)
             ON CONFLICT(item_id) DO UPDATE SET
                price = excluded.price
             WHERE price IS NOT excluded.price",
        )
        .map_err(|error| format!("准备账本写入失败：{error}"))?;
    statement
        .execute(params![price.item_id, price.price])
        .map_err(|error| format!("写单价失败：{error}"))?;
    Ok(())
}
