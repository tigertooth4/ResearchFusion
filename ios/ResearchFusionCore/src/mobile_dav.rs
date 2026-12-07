// iOS 镜像同步与设置同步需要的 WebDAV DELETE；与桌面客户端共用认证、URL 和日志实现。
impl DavClient {
    pub(crate) fn delete(&self, path: &str) -> Result<(), String> {
        let resp = self.send(self.client.delete(self.url(path)))?;
        let status = resp.status();
        self.log_line(format!("DELETE {path} → {status}"));
        // 404 视为已经删除，保证重复执行镜像计划时幂等。
        if status.is_success() || status.as_u16() == 404 {
            Ok(())
        } else {
            let tail = resp.text().unwrap_or_default().chars().take(200).collect::<String>();
            Err(format!("WebDAV DELETE {path} HTTP {status}：{tail}"))
        }
    }
}
