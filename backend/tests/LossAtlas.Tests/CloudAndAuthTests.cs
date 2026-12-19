using LossAtlas.Api.Infrastructure;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace LossAtlas.Tests;

public class CloudAndAuthTests
{
    [Fact]
    public void AzureBlobStorage_ThrowsWhenNeitherConnectionStringNorAccountUrlConfigured()
    {
        var cfg = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Storage:Provider"] = "AzureBlob",
                ["Storage:ContainerName"] = "incident-pdfs"
            })
            .Build();

        Assert.Throws<InvalidOperationException>(() => new AzureBlobStorage(cfg));
    }

    [Fact]
    public void AzureBlobStorage_ConstructsWithAccountUrlAndManagedIdentity()
    {
        var cfg = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Storage:Provider"] = "AzureBlob",
                ["Storage:AccountUrl"] = "https://lossatlasdemo.blob.core.windows.net",
                ["Storage:ContainerName"] = "incident-pdfs"
            })
            .Build();

        var svc = new AzureBlobStorage(cfg);
        Assert.NotNull(svc);
    }

    [Fact]
    public async Task AzureBlobStorage_RejectsPathTraversalBlobKey()
    {
        var cfg = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Storage:AccountUrl"] = "https://lossatlasdemo.blob.core.windows.net",
            })
            .Build();

        var svc = new AzureBlobStorage(cfg);
        await Assert.ThrowsAsync<ArgumentException>(() => svc.OpenReadAsync("../secret.pdf", CancellationToken.None));
    }

    [Fact]
    public void EntraIdMode_RequiresTenantAndClientIds()
    {
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseEnvironment("Testing");
            b.ConfigureAppConfiguration((_, cfg) =>
            {
                cfg.AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["Auth:Mode"] = "EntraId",
                    ["Auth:EntraId:TenantId"] = "",
                    ["Auth:EntraId:ClientId"] = ""
                });
            });
        });

        Assert.Throws<InvalidOperationException>(() => factory.CreateClient());
    }
}
