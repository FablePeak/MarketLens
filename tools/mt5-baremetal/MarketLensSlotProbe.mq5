//+------------------------------------------------------------------+
//| Setup check for a managed MT5 slot. Places no orders.             |
//| Reports whether an EA here can reach the gateway and may trade.   |
//+------------------------------------------------------------------+
#property copyright "MarketLens"
#property version   "1.00"
#property strict

input string GatewayUrl = "http://127.0.0.1:8790";

#define REPORT_FILE "marketlens-slot-probe.json"

int OnInit()
{
   return EventSetTimer(1) ? INIT_SUCCEEDED : INIT_FAILED;
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTimer()
{
   char request[], response[];
   string response_headers;
   ResetLastError();
   int status = WebRequest("GET", GatewayUrl + "/health", "Accept: application/json\r\n",
                           5000, request, response, response_headers);
   int error = (status == -1 ? GetLastError() : 0);
   string body = CharArrayToString(response, 0, WHOLE_ARRAY, CP_UTF8);
   bool gateway = (status == 200 && StringFind(body, "\"execution-gateway\"") >= 0);
   int handle = FileOpen(REPORT_FILE, FILE_WRITE | FILE_TXT | FILE_ANSI, 0, CP_UTF8);
   if(handle == INVALID_HANDLE)
      return;
   FileWriteString(handle, StringFormat(
      "{\"url\":\"%s\",\"status\":%d,\"error\":%d,\"gateway\":%s,"
      "\"terminalTradeAllowed\":%s,\"expertTradeAllowed\":%s,\"build\":%d}",
      GatewayUrl, status, error, gateway ? "true" : "false",
      TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) ? "true" : "false",
      MQLInfoInteger(MQL_TRADE_ALLOWED) ? "true" : "false",
      (int)TerminalInfoInteger(TERMINAL_BUILD)));
   FileClose(handle);
}
