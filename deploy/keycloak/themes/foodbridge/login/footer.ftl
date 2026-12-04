<#macro content>
  <span id="fb-home-meta" data-home-url="${(client.baseUrl)!'/'}" hidden></span>
  <#if properties.localInboxUrl?has_content>
    <footer class="fb-auth-footer">
      <p class="fb-local-inbox">Local preview: emails appear in the <a href="${properties.localInboxUrl}" target="_blank" rel="noopener noreferrer">test inbox</a>.</p>
    </footer>
  </#if>
</#macro>
