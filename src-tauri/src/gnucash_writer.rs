//! GnuCash push payload and the `gnucash_push_transactions` command (scaffold).
//!
//! JSON keys are camelCase and must match `src/core/gnucash-push-types.ts` exactly. The writer
//! body follows `.claude/skills/gnucash-data-model/SKILL.md` (copy-and-swap, backup first, never
//! `slots` or `versions`); it is filled in by a later task.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSplit {
    pub account_guid: String,
    pub value_num: i64,
    pub value_denom: i64,
    pub quantity_num: i64,
    pub quantity_denom: i64,
    pub memo: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushTransaction {
    pub local_id: i64,
    /// 32 lowercase hex characters.
    pub txn_guid: String,
    /// ISO 4217 code; resolved with `namespace IN ('CURRENCY','ISO4217')`.
    pub currency_mnemonic: String,
    /// GnuCash 5.x "YYYY-MM-DD HH:MM:SS".
    pub post_date: String,
    pub enter_date: String,
    pub description: String,
    pub num: String,
    pub splits: Vec<PushSplit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPayload {
    /// When set and different from the book's `Gnucash` table_version: `unknown_schema`.
    #[serde(default)]
    pub expected_schema_version: Option<i64>,
    pub transactions: Vec<PushTransaction>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushWritten {
    pub local_id: i64,
    pub txn_guid: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub backup_path: String,
    pub written: Vec<PushWritten>,
    pub verified: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PushRefusalCode {
    Locked,
    UnknownSchema,
    NotSqlite,
    InvalidPayload,
    BackupFailed,
    ChangedDuringPush,
    VerifyFailed,
    WriteFailed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushRefusal {
    pub code: PushRefusalCode,
    pub message: String,
    /// Set only for `verify_failed`, after the book was replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written: Option<Vec<PushWritten>>,
}

/// Push the payload's transactions into the SQLite GnuCash book at `path`.
#[tauri::command]
pub fn gnucash_push_transactions(
    path: String,
    payload: PushPayload,
) -> Result<PushResult, PushRefusal> {
    let _ = (path, payload);
    Err(PushRefusal {
        code: PushRefusalCode::WriteFailed,
        message: "not implemented".to_string(),
        written: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_and_refusal_use_the_frozen_json_keys() {
        let payload: PushPayload = serde_json::from_str(
            r#"{"transactions":[{"localId":1,"txnGuid":"00000000000000000000000000000001","currencyMnemonic":"USD","postDate":"2026-01-02 10:59:00","enterDate":"2026-01-03 08:00:00","description":"d","num":"","splits":[{"accountGuid":"a","valueNum":-500,"valueDenom":100,"quantityNum":-500,"quantityDenom":100,"memo":""}]}]}"#,
        )
        .unwrap();
        assert_eq!(payload.expected_schema_version, None);
        assert_eq!(payload.transactions[0].splits[0].value_num, -500);
        let refusal = serde_json::to_value(PushRefusal {
            code: PushRefusalCode::ChangedDuringPush,
            message: "m".into(),
            written: None,
        })
        .unwrap();
        assert_eq!(refusal["code"], "changed_during_push");
        assert!(refusal.get("written").is_none());
    }
}
