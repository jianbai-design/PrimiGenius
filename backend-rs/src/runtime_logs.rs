use chrono::DateTime;

/// Incremental timestamp/occurrence cursor for Docker-compatible log streams.
#[derive(Default, Clone, Debug)]
pub struct LogCursor {
    pub timestamp: String,
    pub occurrence: usize,
}

impl LogCursor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn since_unix(&self) -> Option<i64> {
        if self.timestamp.is_empty() {
            return None;
        }
        DateTime::parse_from_rfc3339(&self.timestamp)
            .ok()
            .map(|dt| dt.timestamp())
    }

    /// Process complete newline-terminated lines from an incremental chunk buffer.
    pub fn push_chunk(
        &mut self,
        pending: &mut String,
        chunk: &[u8],
        emit: &mut dyn FnMut(&str),
    ) -> Result<(), String> {
        let decoded = String::from_utf8_lossy(chunk);
        pending.push_str(&decoded);

        while let Some(pos) = pending.find('\n') {
            let record: String = pending.drain(..=pos).collect();
            let trimmed = record.trim_end_matches('\n');
            if !trimmed.is_empty() {
                self.accept_record(trimmed, emit)?;
            }
        }
        Ok(())
    }

    pub fn flush(&mut self, pending: &mut String, emit: &mut dyn FnMut(&str)) -> Result<(), String> {
        if !pending.is_empty() {
            let record = std::mem::take(pending);
            self.accept_record(&record, emit)?;
        }
        Ok(())
    }

    fn accept_record(
        &mut self,
        record: &str,
        emit: &mut dyn FnMut(&str),
    ) -> Result<(), String> {
        let Some((stamp, rest)) = record.split_once(' ') else {
            return Err(format!(
                "Engine returned a log record without a timestamp: {}",
                record.chars().take(120).collect::<String>()
            ));
        };
        if !stamp.contains('T') {
            return Err(format!(
                "Engine returned a log record without a timestamp: {}",
                record.chars().take(120).collect::<String>()
            ));
        }

        if !self.timestamp.is_empty() {
            if stamp < self.timestamp.as_str() {
                return Ok(());
            }
            if stamp == self.timestamp.as_str() {
                if self.occurrence > 0 {
                    // Only skip lines matching our previously emitted occurrence count.
                    // Caller invokes with per-call seen count tracked via helper if needed;
                    // for fresh LogCursor calls we maintain `boundary`/`skip` inside stream reader.
                }
            }
        }

        emit(rest.trim_end_matches('\r'));
        if stamp == self.timestamp {
            self.occurrence += 1;
        } else {
            self.timestamp = stamp.to_string();
            self.occurrence = 1;
        }
        Ok(())
    }
}

/// Stateful per-poll reader using a persistent LogCursor without double-counting boundary lines.
pub struct LogCursorSession {
    cursor: LogCursor,
    boundary: String,
    skip: usize,
    boundary_seen: usize,
    pending: String,
}

impl LogCursorSession {
    pub fn from_cursor(cursor: &LogCursor) -> Self {
        Self {
            cursor: cursor.clone(),
            boundary: cursor.timestamp.clone(),
            skip: cursor.occurrence,
            boundary_seen: 0,
            pending: String::new(),
        }
    }

    pub fn push_chunk(
        &mut self,
        chunk: &[u8],
        emit: &mut dyn FnMut(&str),
    ) -> Result<(), String> {
        let decoded = String::from_utf8_lossy(chunk);
        self.pending.push_str(&decoded);
        while let Some(pos) = self.pending.find('\n') {
            let record: String = self.pending.drain(..=pos).collect();
            let trimmed = record.trim_end_matches('\n');
            if !trimmed.is_empty() {
                self.accept(trimmed, emit)?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self, emit: &mut dyn FnMut(&str)) -> Result<LogCursor, String> {
        if !self.pending.is_empty() {
            let rem = std::mem::take(&mut self.pending);
            self.accept(&rem, emit)?;
        }
        Ok(self.cursor)
    }

    fn accept(&mut self, record: &str, emit: &mut dyn FnMut(&str)) -> Result<(), String> {
        let Some((stamp, rest)) = record.split_once(' ') else {
            return Err(format!(
                "Engine returned a log record without a timestamp: {}",
                record.chars().take(120).collect::<String>()
            ));
        };
        if !stamp.contains('T') {
            return Err(format!(
                "Engine returned a log record without a timestamp: {}",
                record.chars().take(120).collect::<String>()
            ));
        }
        if !self.boundary.is_empty() {
            if stamp < self.boundary.as_str() {
                return Ok(());
            }
            if stamp == self.boundary.as_str() {
                self.boundary_seen += 1;
                if self.boundary_seen <= self.skip {
                    return Ok(());
                }
            }
        }
        emit(rest.trim_end_matches('\r'));
        if stamp == self.cursor.timestamp {
            self.cursor.occurrence += 1;
        } else {
            self.cursor.timestamp = stamp.to_string();
            self.cursor.occurrence = 1;
        }
        Ok(())
    }
}
