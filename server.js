const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// সুরক্ষা সীমা
const EXECUTION_TIMEOUT_SEC = 20;   // সর্বোচ্চ ২০ সেকেন্ড চলবে
const MAX_OUTPUT_CHARS = 10000;     // সর্বোচ্চ ১০,০০০ অক্ষর প্রিন্ট করতে পারবে

app.get("/", (req, res) => {
  res.send("Interactive Java Compiler Server is Running!");
});

wss.on("connection", (ws) => {
  let javaProcess = null;
  let tempDir = null;
  let backupTimer = null;

  const killCurrentProcess = () => {
    if (backupTimer) {
      clearTimeout(backupTimer);
      backupTimer = null;
    }
    if (javaProcess) {
      try {
        // পুরো প্রসেস গ্রুপ কিল করার চেষ্টা (-pid), না পারলে সাধারণ kill
        process.kill(-javaProcess.pid, "SIGKILL");
      } catch (e) {
        try {
          javaProcess.kill("SIGKILL");
        } catch (err) {}
      }
      javaProcess = null;
    }
  };

  ws.on("message", (message) => {
    try {
      const data = JSON.parse(message);

      if (data.type === "run") {
        killCurrentProcess();
        cleanup(tempDir);

        tempDir = fs.mkdtempSync(path.join("/tmp", "java-"));
        const match = data.code.match(/public\s+class\s+([A-Za-z0-9_]+)/);
        const className = match ? match[1] : "Main";
        const filePath = path.join(tempDir, `${className}.java`);

        fs.writeFileSync(filePath, data.code);

        // ১. জাভা কোড কম্পাইল করা (কম্পাইলেও ১০ সেকেন্ডের টাইমআউট)
        const compile = spawn("timeout", ["-s", "KILL", "10s", "javac", filePath]);
        let compileError = "";

        compile.stderr.on("data", (err) => {
          compileError += err.toString();
        });

        compile.on("close", (code) => {
          if (code !== 0) {
            ws.send(JSON.stringify({ type: "output", text: compileError || "Compilation Error or Timeout!" }));
            ws.send(JSON.stringify({ type: "exit" }));
            cleanup(tempDir);
            return;
          }

          // ২. লিনাক্সের নিজস্ব 'timeout' কমান্ড দিয়ে Java রান করা (detached: true যাতে প্রসেস গ্রুপ কিল করা যায়)
          javaProcess = spawn(
            "timeout",
            ["-s", "KILL", `${EXECUTION_TIMEOUT_SEC}s`, "java", "-Xmx128m", "-cp", tempDir, className],
            { detached: true }
          );

          let totalOutputChars = 0;
          let isTerminated = false;

          // ব্যাকআপ টাইমার (যদি কোনো কারণে লিনাক্স timeout মিস করে, ২১ সেকেন্ডে Node.js কিল করবে)
          backupTimer = setTimeout(() => {
            if (!isTerminated) {
              isTerminated = true;
              killCurrentProcess();
              ws.send(JSON.stringify({
                type: "output",
                text: `\n\n⚠️ Time Limit Exceeded (${EXECUTION_TIMEOUT_SEC}s): Infinite Loop detected!\n`
              }));
              ws.send(JSON.stringify({ type: "exit" }));
              cleanup(tempDir);
            }
          }, (EXECUTION_TIMEOUT_SEC + 1) * 1000);

          javaProcess.stdout.on("data", (out) => {
            if (isTerminated) return;

            const chunk = out.toString();
            totalOutputChars += chunk.length;

            // আউটপুট ফ্লাড চেক
            if (totalOutputChars > MAX_OUTPUT_CHARS) {
              isTerminated = true;
              killCurrentProcess();
              ws.send(JSON.stringify({
                type: "output",
                text: `\n\n⚠️ Output Limit Exceeded: Too much text printed (Infinite Loop)!\n`
              }));
              ws.send(JSON.stringify({ type: "exit" }));
              cleanup(tempDir);
              return;
            }

            ws.send(JSON.stringify({ type: "output", text: chunk }));
          });

          javaProcess.stderr.on("data", (err) => {
            if (!isTerminated) {
              ws.send(JSON.stringify({ type: "output", text: err.toString() }));
            }
          });

          javaProcess.on("close", (exitCode, signal) => {
            if (isTerminated) return;
            isTerminated = true;
            clearTimeout(backupTimer);

            // লিনাক্স timeout কমান্ড SIGKILL দিলে exitCode হয় 137
            if (exitCode === 137 || signal === "SIGKILL") {
              ws.send(JSON.stringify({
                type: "output",
                text: `\n\n⚠️ Time Limit Exceeded (${EXECUTION_TIMEOUT_SEC}s): Infinite Loop detected!\n`
              }));
            }

            ws.send(JSON.stringify({ type: "exit" }));
            javaProcess = null;
            cleanup(tempDir);
          });
        });

      } else if (data.type === "input") {
        if (javaProcess && javaProcess.stdin.writable) {
          javaProcess.stdin.write(data.text + "\n");
        }
      }
    } catch (e) {
      ws.send(JSON.stringify({ type: "output", text: "Server Error: " + e.message }));
    }
  });

  ws.on("close", () => {
    killCurrentProcess();
    cleanup(tempDir);
  });
});

function cleanup(dir) {
  if (dir && fs.existsSync(dir)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {}
  }
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
